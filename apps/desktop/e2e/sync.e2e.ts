// End-to-end tests for sync: milestone 1, sharing (milestone 2), the server
// admin section and restores (milestone 3).

import * as fsp from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startServer, type TestServer } from "../../../packages/sync/test/helpers/server";
import { SyncAccount } from "../../../packages/sync/src/account";
import { SyncApi } from "../../../packages/sync/src/api";
import { recoveryAuthKey, recoveryKeyFromWords } from "../../../packages/sync/src/crypto";
import { Keyring, safetyCode } from "../../../packages/sync/src/keyring";
import { device, joinRemote, snapshot } from "../../../packages/sync/test/helpers/devices";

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

/** Electron flags for a device without a system keystore: Chromium's plain
 * text store, which the app does not count as one. */
const NO_KEYSTORE = ["--password-store=basic"];

async function instance(files: Record<string, string> = {}, flags: string[] = []): Promise<Instance> {
  const v = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-v-"));
  const u = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-u-"));
  for (const [rel, text] of Object.entries(files)) await fsp.writeFile(path.join(v, rel), text);
  const a = await electron.launch({
    args: [...flags, APP_DIR],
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
/** The first account on the server, its admin (password "e2e password long"). */
let adminEmail: string | null = null;

/** Sign up; the first account on the server spends the setup code. */
async function signUp(w: Page, email: string, password = "e2e password long") {
  await openSyncSettings(w);
  await w.fill(".sync-settings input[name=server]", server.url);
  await w.click(".sync-auth-mode button:has-text('Create account')");
  await w.fill(".sync-settings input[name=email]", email);
  await w.fill(".sync-settings input[name=password]", password);
  if (server.setupCode && emails === 1) {
    await w.fill(".sync-settings input[name=setupCode]", server.setupCode);
    adminEmail = email;
  }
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

  test("without a system keystore, a connected folder asks to log in at start", async () => {
    const email = nextEmail();
    const a = await instance({ "Start.md": "start\n" }, NO_KEYSTORE);
    const keystore = await a.win.evaluate(() =>
      (window as unknown as { require(m: string): typeof import("electron") }).require("electron").ipcRenderer.invoke("secret:available"),
    );
    expect(keystore).toBe(false);
    await signUp(a.win, email);
    await confirmRecovery(a.win);
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle");
    await a.app.close();
    a.app = await electron.launch({
      args: [...NO_KEYSTORE, APP_DIR],
      executablePath: ELECTRON,
      env: { ...process.env, TESSERA_OPEN_VAULT: a.vault, TESSERA_USER_DATA: a.userData },
    });
    a.win = await a.app.firstWindow();
    await a.win.waitForSelector(".nav-files-container");
    await waitFor(async () => (await syncState(a.win)) === "log-in", 10_000, "log in shown");
    expect(await a.win.textContent(".status-bar .sync-status")).toContain("Log in to sync");
    await a.win.click(".status-bar .sync-status");
    await a.win.waitForSelector(".sync-settings input[name=password]");
    expect(await a.win.textContent(".sync-settings .sync-log-in-note")).toContain("no system keystore");
    expect(await a.win.inputValue(".sync-settings input[name=server]")).toBe(server.url);
    await a.win.fill(".sync-settings input[name=email]", email);
    await a.win.fill(".sync-settings input[name=password]", "e2e password long");
    await a.win.click(".sync-settings .sync-submit");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle after login");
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

// ----- sharing in the app -----

/** Folders made for joined vaults, removed after each test. */
const joinedFolders: string[] = [];
afterEach(async () => {
  for (const f of joinedFolders.splice(0)) await fsp.rm(f, { recursive: true, force: true });
});

async function closeSettings(w: Page) {
  if (await w.isVisible(".sync-settings")) await w.keyboard.press("Escape");
  await w.waitForSelector(".sync-settings", { state: "detached" });
}

/** Run a sync on this instance from the sync panel. */
async function syncNow(w: Page) {
  await closeSettings(w);
  if (!(await w.isVisible(".sync-panel"))) await w.click(".status-bar .sync-status");
  await w.click(".sync-panel button:has-text('Sync now')");
}

const syncRole = (w: Page) => w.getAttribute(".status-bar .sync-status", "data-role");

/** An owner with a new remote vault "Team notes" made from `files`. */
async function owner(files: Record<string, string>): Promise<Instance & { email: string }> {
  const a = await instance(files);
  const email = nextEmail();
  await signUp(a.win, email);
  await confirmRecovery(a.win);
  await a.win.fill(".sync-connect input[name=vaultName]", "Team notes");
  await a.win.click(".sync-connect button:has-text('Create remote vault')");
  await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "owner idle");
  return Object.assign(a, { email });
}

/** Make an invite link in the owner's Members section. */
async function invite(a: Instance, role: "editor" | "reader"): Promise<string> {
  await openSyncSettings(a.win);
  await a.win.selectOption(".sync-members select[name=inviteRole]", role);
  await a.win.click(".sync-members button:has-text('Copy invite link')");
  await a.win.waitForSelector(".sync-members input.sync-invite-link");
  await a.win.waitForSelector(".sync-members :text('Anyone with this link can join until it is used or expires in 7 days.')");
  const link = await a.win.inputValue(".sync-members input.sync-invite-link");
  expect(link).toMatch(/^tessera:\/\/invite\?/);
  return link;
}

/** A second user, signed up in a folder of their own. */
async function member(): Promise<Instance & { email: string }> {
  const b = await instance();
  const email = nextEmail();
  await signUp(b.win, email);
  await confirmRecovery(b.win);
  return Object.assign(b, { email });
}

/** Paste or open the link; the app asks before accepting anything. */
async function openLink(b: Instance, link: string, how: "paste" | "open" = "paste") {
  if (how === "paste") {
    if (!(await b.win.isVisible(".sync-settings"))) await openSyncSettings(b.win);
    await b.win.fill(".sync-settings input[name=inviteLink]", link);
    await b.win.click(".sync-settings button:has-text('Join')");
  } else {
    // A second launch with the link, as the system does for tessera:// links:
    // it hands the link to the running instance and quits.
    await closeSettings(b.win);
    const { spawn } = await import("node:child_process");
    // Like Playwright's own launches: without --no-sandbox, Electron cannot
    // start on Linux systems that restrict user namespaces (Ubuntu's CI).
    const flags = process.platform === "linux" ? ["--no-sandbox"] : [];
    const child = spawn(ELECTRON, [APP_DIR, ...flags, link], { env: { ...process.env, TESSERA_USER_DATA: b.userData }, stdio: "ignore" });
    await new Promise((r) => child.once("exit", r));
  }
  // Generous: key derivation (Argon2) is slow on shared CI machines.
  await b.win.waitForSelector(".invite-accept .invite-confirm", { timeout: 60_000 });
  expect(await b.win.textContent(".invite-accept .invite-confirm")).toContain('Join "Team notes"');
}

/** Open the link, confirm, and pick a new folder (the folder dialog answers
 * with it). Returns the folder. */
async function joinWith(
  link: string,
  how: "paste" | "open" = "paste",
  existing?: Instance,
): Promise<{ b: Instance; folder: string }> {
  const b = existing ?? (await member());
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-joined-"));
  joinedFolders.push(folder);
  await b.app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [p] })) as unknown as typeof dialog.showOpenDialog;
  }, folder);
  await openLink(b, link, how);
  await b.win.click(".invite-accept .invite-confirm button:has-text('Join')");
  await b.win.waitForSelector(".invite-accept .invite-choose", { timeout: 15_000 });
  expect(await b.win.textContent(".invite-accept")).toContain("Team notes");
  await b.win.click(".invite-accept button:has-text('Choose folder')");
  await b.win.waitForSelector(".invite-accept", { state: "detached", timeout: 15_000 });
  // Pending, or already activated by an owner device that is running.
  await waitFor(async () => !!(await syncRole(b.win)), 15_000, "a role");
  return { b, folder };
}

/** Sync `b` now and then until its role is `role`: a running owner device
 * activates a member on its own, and the member sees it at its next sync. */
async function roleBecomes(b: Instance, role: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await syncRole(b.win)) === role) return;
    await syncNow(b.win);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out after ${ms} ms waiting for the ${role} role`);
}

/** Start an instance's app again on its folder and app data. */
async function relaunch(i: Instance) {
  i.app = await electron.launch({
    args: [APP_DIR],
    executablePath: ELECTRON,
    env: { ...process.env, TESSERA_OPEN_VAULT: i.vault, TESSERA_USER_DATA: i.userData },
  });
  i.win = await i.app.firstWindow();
  await i.win.waitForSelector(".nav-files-container");
}

const editorText = (w: Page) => w.textContent(".workspace-leaf.mod-active .cm-content");

async function openNote(w: Page, file: string) {
  await w.waitForSelector(`.nav-file-title[data-path="${file}"]`, { timeout: 15_000 });
  await w.click(`.nav-file-title[data-path="${file}"]`);
  await w.waitForSelector(".workspace-leaf.mod-active .cm-content");
}

describe("sharing in the app", () => {
  test("owner invites by link and a second user joins and edits", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const link = await invite(a, "editor");
    // The keyring version seen is kept on this device.
    const seen = await a.win.evaluate(
      () =>
        new Promise<number[]>((resolve, reject) => {
          const r = indexedDB.open("tessera-sync");
          r.onsuccess = () => {
            const all = r.result.transaction("keyring-seen").objectStore("keyring-seen").getAll();
            all.onsuccess = () => resolve(all.result as number[]);
            all.onerror = () => reject(all.error);
          };
          r.onerror = () => reject(r.error);
        }),
    );
    expect(Math.max(0, ...seen)).toBeGreaterThan(0);

    // Every owner device is offline while the member joins.
    await a.app.close();
    const { b, folder } = await joinWith(link);
    expect(await syncRole(b.win)).toBe("pending");
    // Pending members read straight away and wait for the owner.
    await waitFor(() => fileExists(path.join(folder, "Start.md")), 15_000, "Start.md for the pending member");
    await syncNow(b.win);
    await b.win.waitForSelector(".sync-panel :text('Waiting for the owner to approve')");

    // The owner's app activates the member once it is back.
    await relaunch(a);
    await roleBecomes(b, "editor");

    await openSyncSettings(a.win);
    await a.win.waitForSelector(".sync-members .sync-member .sync-safety-code");
    expect(await a.win.locator(".sync-members .sync-member").count()).toBe(2);
    await a.win.waitForSelector(".sync-members :text('Email as reported by the server. Compare safety codes to be sure.')");
    await closeSettings(a.win);

    await openNote(b.win, "Start.md");
    await b.win.click(".workspace-leaf.mod-active .cm-content");
    await b.win.keyboard.press("Control+End");
    await b.win.keyboard.type("edited by B");
    await waitFor(
      async () => (await fsp.readFile(path.join(a.vault, "Start.md"), "utf8")).includes("edited by B"),
      20_000,
      "B's edit on A",
    );
  });

  test("a reader cannot type in a shared note", { timeout: 180_000 }, async () => {
    const a = await owner({ "Shared.md": "shared text\n" });
    const link = await invite(a, "reader");
    // Every owner device is offline while the reader joins.
    await a.app.close();
    const { b, folder } = await joinWith(link, "open");
    await waitFor(() => fileExists(path.join(folder, "Shared.md")), 15_000, "Shared.md for the reader");

    await openNote(b.win, "Shared.md");
    await b.win.waitForSelector(".workspace-leaf.mod-active :text('Waiting for the owner to approve your access.')");
    expect(await b.win.getAttribute(".workspace-leaf.mod-active .cm-content", "contenteditable")).toBe("false");

    await relaunch(a);
    await roleBecomes(b, "reader");
    await b.win.waitForSelector(".workspace-leaf.mod-active :text('Read-only: you can view this shared vault but not edit it.')");
    expect(await b.win.getAttribute(".workspace-leaf.mod-active .cm-content", "contenteditable")).toBe("false");

    await b.win.click(".workspace-leaf.mod-active .cm-content");
    await b.win.keyboard.type("typed by the reader");
    await new Promise((r) => setTimeout(r, 2000));
    expect(await editorText(b.win)).not.toContain("typed by the reader");
    expect(await fsp.readFile(path.join(folder, "Shared.md"), "utf8")).toBe("shared text\n");
  });

  test("removing a member shows them removed and keeps their files", async () => {
    const a = await owner({ "Kept.md": "kept\n" });
    const link = await invite(a, "editor");
    const { b, folder } = await joinWith(link);
    await waitFor(() => fileExists(path.join(folder, "Kept.md")), 15_000, "Kept.md for the member");
    // The owner's app is told the invite was accepted and activates the
    // member without a sync started there.
    await roleBecomes(b, "editor");

    await openSyncSettings(a.win);
    await a.win.waitForSelector(".sync-members .sync-member button:has-text('Remove')");
    await a.win.click(".sync-members .sync-member button:has-text('Remove')");
    await a.win.waitForSelector(".modal.mod-confirmation :text('key')");
    await a.win.click(".modal.mod-confirmation button:has-text('Remove')");
    await waitFor(async () => (await a.win.locator(".sync-members .sync-member").count()) === 1, 15_000, "member gone from the list");

    await syncNow(b.win);
    await waitFor(async () => (await syncState(b.win)) === "removed", 15_000, "removed state");
    await b.win.waitForSelector(".sync-panel :text('You were removed from this vault; your files here stay as they are')");
    expect(await fsp.readFile(path.join(folder, "Kept.md"), "utf8")).toBe("kept\n");
  });

  test("an opened invite asks first: Cancel changes nothing, and Later connects from settings", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const link = await invite(a, "editor");
    const b = await member();

    await openLink(b, link);
    await b.win.click(".invite-accept button:has-text('Cancel')");
    await b.win.waitForSelector(".invite-accept", { state: "detached" });
    const outside = await SyncAccount.logIn(new SyncApi(server.url), b.email, "e2e password long", { name: "Check", platform: "test" });
    expect(await outside.api.vaults()).toEqual([]);
    expect((await outside.api.getKeyring()).version).toBe(0);

    // Join, then "Later": the vault is connected from Sync settings instead.
    await openLink(b, link);
    await b.win.click(".invite-accept .invite-confirm button:has-text('Join')");
    await b.win.waitForSelector(".invite-accept .invite-choose", { timeout: 15_000 });
    await b.win.click(".invite-accept button:has-text('Later')");
    await b.win.waitForSelector(".invite-accept", { state: "detached" });
    await closeSettings(b.win);
    await openSyncSettings(b.win);
    await b.win.click(".sync-remote-vault:has-text('Team notes') button:has-text('Connect')", { timeout: 15_000 });
    // Pending, or already activated by the owner's running app.
    await waitFor(async () => ["pending", "editor"].includes((await syncRole(b.win)) ?? ""), 15_000, "a role");
    await waitFor(() => fileExists(path.join(b.vault, "Start.md")), 15_000, "Start.md in the connected folder");
  });

  test("an owner device names whose keys changed, with both safety codes", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const link = await invite(a, "editor");
    const b = await member();
    // Another of the owner's devices pinned other keys for B earlier.
    const device = { name: "Check", platform: "test" };
    const bOutside = await SyncAccount.logIn(new SyncApi(server.url), b.email, "e2e password long", device);
    const aOutside = await SyncAccount.logIn(new SyncApi(server.url), a.email, "e2e password long", device);
    const ring = await Keyring.load(aOutside.api, aOutside);
    const earlier = { boxPublic: new Uint8Array(randomBytes(32)), signPublic: new Uint8Array(randomBytes(32)) };
    // Pinned earlier by another device: no history, unlike a confirmed replacement.
    ring.pins.set(bOutside.userId, { ...earlier, via: "safety-code", at: Date.now() });
    await ring.save();

    await joinWith(link, "paste", b);
    await syncNow(a.win);
    await syncNow(a.win);
    const entry = ".sync-panel .sync-sharing-warning";
    await a.win.waitForSelector(entry, { timeout: 15_000 });
    expect(await a.win.locator(entry).count()).toBe(1);
    const text = (await a.win.textContent(entry)) ?? "";
    expect(text).toContain(b.email);
    expect(text).toContain(safetyCode(earlier.boxPublic, earlier.signPublic));
    expect(text).toContain(safetyCode(bOutside.keys.boxPublic, bOutside.keys.signPublic));
    expect(await syncRole(b.win)).toBe("pending");

    // Once the owner checked the new safety code with B, B is added.
    await a.win.click(`${entry} button:has-text('I checked the new safety code with them')`);
    await waitFor(async () => (await a.win.locator(entry).count()) === 0, 10_000, "the warning gone");
    await roleBecomes(b, "editor");
  });

  test("an invite whose owner keys differ from the pinned ones shows both safety codes", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const link = await invite(a, "editor");
    const b = await member();
    // Another of B's devices pinned other keys for the owner earlier.
    const device = { name: "Check", platform: "test" };
    const aOutside = await SyncAccount.logIn(new SyncApi(server.url), a.email, "e2e password long", device);
    const bOutside = await SyncAccount.logIn(new SyncApi(server.url), b.email, "e2e password long", device);
    const ring = await Keyring.load(bOutside.api, bOutside);
    const earlier = { boxPublic: new Uint8Array(randomBytes(32)), signPublic: new Uint8Array(randomBytes(32)) };
    // Pinned earlier by another device: no history, unlike a confirmed replacement.
    ring.pins.set(aOutside.userId, { ...earlier, via: "safety-code", at: Date.now() });
    await ring.save();

    await b.win.fill(".sync-settings input[name=inviteLink]", link);
    await b.win.click(".sync-settings button:has-text('Join')");
    await b.win.waitForSelector(".invite-accept .sync-error", { timeout: 15_000 });
    const text = (await b.win.textContent(".invite-accept .sync-error")) ?? "";
    expect(text).toContain(safetyCode(earlier.boxPublic, earlier.signPublic));
    expect(text).toContain(safetyCode(aOutside.keys.boxPublic, aOutside.keys.signPublic));
    expect(await b.win.locator(".invite-accept .invite-confirm").count()).toBe(0);
    expect(await bOutside.api.vaults()).toEqual([]);

    // Once B checked the new safety code with the owner, the invite reads.
    await b.win.click(".invite-accept button:has-text('I checked the new safety code with them')");
    await b.win.waitForSelector(".invite-accept .invite-confirm", { timeout: 15_000 });
    const pin = (await Keyring.load(bOutside.api, bOutside)).pins.get(aOutside.userId)!;
    expect(pin.via).toBe("safety-code");
    expect(safetyCode(pin.boxPublic, pin.signPublic)).toBe(safetyCode(aOutside.keys.boxPublic, aOutside.keys.signPublic));
  });

  test("a revocation refused for changed keys says so once and is not retried", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const b = await member();
    await joinWith(await invite(a, "editor"), "paste", b);
    await roleBecomes(b, "editor");
    // Another of the owner's devices pinned other keys for B since.
    const device = { name: "Check", platform: "test" };
    const bOutside = await SyncAccount.logIn(new SyncApi(server.url), b.email, "e2e password long", device);
    const aOutside = await SyncAccount.logIn(new SyncApi(server.url), a.email, "e2e password long", device);
    const ring = await Keyring.load(aOutside.api, aOutside);
    const earlier = { boxPublic: new Uint8Array(randomBytes(32)), signPublic: new Uint8Array(randomBytes(32)) };
    // Pinned earlier by another device: no history, unlike a confirmed replacement.
    ring.pins.set(bOutside.userId, { ...earlier, via: "safety-code", at: Date.now() });
    await ring.save();

    await invite(a, "reader");
    await a.win.click(".sync-members .sync-open-invite button:has-text('Revoke')");
    await a.win.waitForSelector(".sync-settings .sync-error:has-text('differ')", { timeout: 15_000 });
    expect(await a.win.textContent(".sync-settings .sync-error")).not.toContain("retried");
    expect(await a.win.locator(".sync-members .sync-open-invite").count()).toBe(1);
    expect(await a.win.locator(".sync-members .sync-open-invite.is-revoking").count()).toBe(0);

    // Later syncs do not try again or warn again.
    await syncNow(a.win);
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "owner idle");
    await syncNow(a.win);
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "owner idle again");
    await new Promise((r) => setTimeout(r, 1000));
    const entry = ".sync-panel .sync-sharing-warning";
    expect(await a.win.locator(entry).count()).toBe(1);
    const text = (await a.win.textContent(entry)) ?? "";
    expect(text).toContain(b.email);
    expect(text).toContain(safetyCode(earlier.boxPublic, earlier.signPublic));
    expect(text).toContain(safetyCode(bOutside.keys.boxPublic, bOutside.keys.signPublic));
  });

  test("lost device: another member's app shows the notice and keeps syncing", async () => {
    // B owns the vault; A is an editor in it, with a second device that is lost.
    const b = await owner({ "Start.md": "start\n" });
    const a = await member();
    const { folder } = await joinWith(await invite(b, "editor"), "paste", a);
    await roleBecomes(a, "editor");
    await waitFor(() => fileExists(path.join(folder, "Start.md")), 15_000, "Start.md for A");
    const lost = await SyncAccount.logIn(new SyncApi(server.url), a.email, "e2e password long", {
      name: "Old laptop",
      platform: "test",
    });
    const oldCode = safetyCode(lost.keys.boxPublic, lost.keys.signPublic);

    // A replaces its keys from the devices list.
    await openSyncSettings(a.win);
    await a.win.click(".sync-settings button:has-text('Show devices')");
    await a.win.click(".sync-device:has-text('Old laptop') button:has-text('I lost this device')");
    const modal = ".modal.lost-device";
    await a.win.waitForSelector(modal);
    expect(await a.win.textContent(modal)).toContain(
      "This signs out all your other devices, replaces your keys and password, and moves every vault you are in to new keys. Log in again on your other devices with the new password.",
    );
    expect(await a.win.locator(".sync-device:has-text('(this device)') button:has-text('I lost this device')").count()).toBe(0);
    await a.win.fill(`${modal} input[name=currentPassword]`, "e2e password long");
    await a.win.fill(`${modal} input[name=newPassword]`, "new e2e password long");
    await a.win.fill(`${modal} input[name=repeatPassword]`, "new e2e password long");
    await a.win.click(`${modal} button[type=submit]`);
    await a.win.waitForSelector(`${modal} .sync-recovery-words`, { timeout: 30_000 });
    expect(await a.win.locator(`${modal} .sync-recovery-words li`).count()).toBe(24);
    expect(await a.win.isDisabled(`${modal} .sync-continue`)).toBe(true);
    await a.win.check(`${modal} input[name=recoverySaved]`);
    await a.win.click(`${modal} .sync-continue`);
    await a.win.waitForSelector(modal, { state: "detached" });
    // The lost device is signed out, and the new password logs in.
    await expect(lost.api.vaults()).rejects.toMatchObject({ status: 401 });
    const now = await SyncAccount.logIn(new SyncApi(server.url), a.email, "new e2e password long", { name: "Check", platform: "test" });
    const newCode = safetyCode(now.keys.boxPublic, now.keys.signPublic);
    expect(newCode).not.toBe(oldCode);

    // B's owner app accepts the change and shows the notice, once.
    const entry = ".sync-panel .sync-key-notice";
    const end = Date.now() + 30_000;
    while ((await b.win.locator(entry).count()) === 0) {
      if (Date.now() > end) throw new Error("Timed out waiting for the key notice on B");
      await syncNow(b.win);
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(await b.win.locator(entry).count()).toBe(1);
    const text = (await b.win.textContent(entry)) ?? "";
    expect(text).toContain(`${a.email} changed keys after losing a device`);
    expect(text).toContain(oldCode);
    expect(text).toContain(newCode);
    expect(await b.win.locator(`${entry} button:has-text('Remove')`).count()).toBe(1);

    // A keeps syncing: an edit made after B accepted reaches B.
    await waitFor(async () => (await syncState(a.win)) === "idle", 20_000, "A idle");
    await syncNow(a.win);
    await waitFor(async () => (await syncState(a.win)) === "idle", 20_000, "A idle after its key change");
    await fsp.writeFile(path.join(folder, "After the loss.md"), "written by A with new keys\n");
    await waitFor(() => fileExists(path.join(b.vault, "After the loss.md")), 30_000, "A's edit on B");
    expect(await fsp.readFile(path.join(b.vault, "After the loss.md"), "utf8")).toBe("written by A with new keys\n");
  });
  test("I lost a device is offered with no other device listed, and replaces the keys", async () => {
    const email = nextEmail();
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, email);
    await confirmRecovery(a.win);
    // The lost device was signed out already: only this one is listed.
    const lost = await SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Stolen phone", platform: "test" });
    const oldCode = safetyCode(lost.keys.boxPublic, lost.keys.signPublic);
    await lost.api.logout();
    await a.win.click(".sync-settings button:has-text('Show devices')");
    await a.win.waitForSelector(".sync-device");
    expect(await a.win.locator(".sync-device").count()).toBe(1);
    expect(await a.win.locator(".sync-device button:has-text('I lost this device')").count()).toBe(0);

    await a.win.click(".sync-settings .sync-lost-any button:has-text('I lost a device')");
    const modal = ".modal.lost-device";
    await a.win.waitForSelector(modal);
    expect(await a.win.textContent(`${modal} .modal-title`)).toBe("I lost a device");
    await a.win.fill(`${modal} input[name=currentPassword]`, "e2e password long");
    await a.win.fill(`${modal} input[name=newPassword]`, "new e2e password long");
    await a.win.fill(`${modal} input[name=repeatPassword]`, "new e2e password long");
    await a.win.click(`${modal} button[type=submit]`);
    await a.win.waitForSelector(`${modal} .sync-recovery-words`, { timeout: 30_000 });
    await a.win.check(`${modal} input[name=recoverySaved]`);
    await a.win.click(`${modal} .sync-continue`);
    await a.win.waitForSelector(modal, { state: "detached" });
    await expect(SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" })).rejects.toThrow();
    const now = await SyncAccount.logIn(new SyncApi(server.url), email, "new e2e password long", { name: "Check", platform: "test" });
    expect(safetyCode(now.keys.boxPublic, now.keys.signPublic)).not.toBe(oldCode);
  });
});

// ----- history, deleted files and per-device choices -----

async function runCommand(w: Page, name: string) {
  await closeSettings(w);
  await w.keyboard.press("Control+p");
  await w.fill(".prompt-input", name);
  await w.click(`.suggestion-item:has-text('${name}')`);
}

/** Another session of this account, to see what reached the server. */
async function serverChanges(email: string) {
  const outside = await SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" });
  const [vaultInfo] = await outside.api.vaults();
  return async () => (await outside.api.changes(vaultInfo!.id, 0, 500)).changes;
}

const readText = (p: string) => fsp.readFile(p, "utf8").catch(() => null);

describe("history in the app", () => {
  test("restore an earlier version from history", async () => {
    const a = await owner({ "Note.md": "first version\n" });
    const changes = await serverChanges(a.email);
    await fsp.writeFile(path.join(a.vault, "Note.md"), "second version\n");
    await waitFor(async () => (await changes()).length === 2, 20_000, "second version on the server");
    await closeSettings(a.win);
    await openNote(a.win, "Note.md");

    await runCommand(a.win, "Open version history");
    const modal = ".modal.mod-version-history";
    await waitFor(async () => (await a.win.locator(`${modal} .version-entry`).count()) === 2, 15_000, "two versions");
    const text = (await a.win.textContent(modal)) ?? "";
    expect(text).toContain(`${a.email} (as reported by the server)`);
    // Newest first: the last entry is the first version.
    await a.win.locator(`${modal} .version-entry`).last().click();
    await a.win.waitForSelector(`${modal} .file-recovery-diff .diff-added:has-text('first')`);
    expect(await a.win.locator(`${modal} .version-entry > div`).first().textContent()).toContain("(as reported by the server)");
    await a.win.click(`${modal} button:has-text('Restore')`);
    await a.win.waitForSelector(".modal.mod-confirmation :text('saved as a file recovery snapshot')");
    await a.win.click(".modal.mod-confirmation button:has-text('Restore')");
    await a.win.waitForSelector(modal, { state: "detached" });
    await waitFor(async () => (await readText(path.join(a.vault, "Note.md"))) === "first version\n", 10_000, "restored on disk");
    await waitFor(async () => (await editorText(a.win))?.includes("first version") ?? false, 10_000, "restored in the editor");
    await waitFor(async () => (await changes()).length === 3, 20_000, "restore uploaded as a new version");
  });

  test("restore a deleted file", async () => {
    const a = await owner({ "Gone.md": "precious\n", "Keep.md": "keep\n" });
    const changes = await serverChanges(a.email);
    await fsp.rm(path.join(a.vault, "Gone.md"));
    await waitFor(async () => (await changes()).some((c) => c.deleted), 20_000, "deletion on the server");

    const modal = ".modal.mod-deleted-files";
    const restore = async () => {
      await runCommand(a.win, "Show deleted files");
      await a.win.waitForSelector(`${modal} .deleted-entry:has-text('Gone.md')`, { timeout: 15_000 });
      expect(await a.win.textContent(modal)).toContain(`${a.email} (as reported by the server)`);
      expect(await a.win.textContent(`${modal} .deleted-entry`)).toContain("(as reported by the server) by:");
      await a.win.click(`${modal} .deleted-entry:has-text('Gone.md') button:has-text('Restore')`);
    };
    await restore();
    await waitFor(async () => (await readText(path.join(a.vault, "Gone.md"))) === "precious\n", 10_000, "Gone.md back");
    await waitFor(async () => (await changes()).length === 4, 20_000, "restore uploaded");

    // Deleted again, with its path taken since: restored beside it.
    await a.win.keyboard.press("Escape");
    await fsp.rm(path.join(a.vault, "Gone.md"));
    await waitFor(async () => (await changes()).length === 5, 20_000, "second deletion");
    await runCommand(a.win, "Show deleted files");
    await a.win.waitForSelector(`${modal} .deleted-entry:has-text('Gone.md')`, { timeout: 15_000 });
    await fsp.writeFile(path.join(a.vault, "Gone.md"), "someone else\n");
    await a.win.waitForSelector('.nav-file-title[data-path="Gone.md"]', { timeout: 15_000 });
    await a.win.click(`${modal} .deleted-entry:has-text('Gone.md') button:has-text('Restore')`);
    await waitFor(async () => (await readText(path.join(a.vault, "Gone 1.md"))) === "precious\n", 10_000, "Gone 1.md");
    expect(await readText(path.join(a.vault, "Gone.md"))).toBe("someone else\n");
  });

  test("turning off images stops their sync on this device only", async () => {
    const a = await owner({ "Start.md": "start\n" });
    const b = await instance();
    await logIn(b.win, a.email);
    await b.win.click(".sync-remote-vault:has-text('Team notes') button:has-text('Connect')");
    await waitFor(() => fileExists(path.join(b.vault, "Start.md")), 10_000, "Start.md on B");
    await fsp.mkdir(path.join(a.vault, "Private"));
    await waitFor(() => fileExists(path.join(b.vault, "Private")), 15_000, "folder on B");

    await b.win.uncheck(".sync-settings input[name=sync-images]");
    await b.win.check('.sync-settings .sync-excluded-folders input[value="Private"]');
    await closeSettings(b.win);

    await fsp.writeFile(path.join(a.vault, "from-a.png"), "png from A");
    await fsp.writeFile(path.join(a.vault, "Private", "secret.md"), "secret\n");
    await fsp.writeFile(path.join(a.vault, "After.md"), "after\n");
    await waitFor(() => fileExists(path.join(b.vault, "After.md")), 15_000, "After.md on B");
    await syncNow(b.win);
    await waitFor(async () => (await syncState(b.win)) === "idle", 10_000, "B idle");
    expect(await fileExists(path.join(b.vault, "from-a.png"))).toBe(false);
    expect(await fileExists(path.join(b.vault, "Private", "secret.md"))).toBe(false);

    await fsp.writeFile(path.join(b.vault, "from-b.png"), "png from B");
    await fsp.writeFile(path.join(b.vault, "Marker.md"), "marker\n");
    await waitFor(() => fileExists(path.join(a.vault, "Marker.md")), 15_000, "Marker.md on A");
    expect(await fileExists(path.join(a.vault, "from-b.png"))).toBe(false);
    expect(await fileExists(path.join(a.vault, "from-a.png"))).toBe(true);
    // The other device's choices are its own.
    await openSyncSettings(a.win);
    expect(await a.win.isChecked(".sync-settings input[name=sync-images]")).toBe(true);

    // Kept on this device across a restart of the settings, and undone here.
    await openSyncSettings(b.win);
    expect(await b.win.isChecked(".sync-settings input[name=sync-images]")).toBe(false);
    await b.win.check(".sync-settings input[name=sync-images]");
    await waitFor(() => fileExists(path.join(b.vault, "from-a.png")), 15_000, "from-a.png on B");
    await waitFor(() => fileExists(path.join(a.vault, "from-b.png")), 15_000, "from-b.png on A");

    // Renaming the excluded folder here keeps it excluded, and saved so.
    expect(await b.win.textContent(".sync-choices")).toContain("removes it from your other devices");
    expect(await b.win.textContent(".sync-choices")).toContain(
      "Folders renamed outside Tessera (for example in Obsidian) or while it is closed lose their exclusion, and their files then sync.",
    );
    await closeSettings(b.win);
    await b.win.click('.nav-folder-title[data-path="Private"]', { button: "right" });
    await b.win.click(".menu-item:has-text('Rename')");
    await b.win.fill(".nav-rename-input", "Secret");
    await b.win.press(".nav-rename-input", "Enter");
    const savedExclusions = () =>
      b.win.evaluate(
        () =>
          new Promise<string[]>((resolve, reject) => {
            const r = indexedDB.open("tessera-sync");
            r.onsuccess = () => {
              const all = r.result.transaction("connections").objectStore("connections").getAll();
              all.onsuccess = () => resolve((all.result as { options: { excludedFolders: string[] } }[]).flatMap((c) => c.options.excludedFolders));
              all.onerror = () => reject(all.error);
            };
            r.onerror = () => reject(r.error);
          }),
      );
    await waitFor(async () => (await savedExclusions()).join() === "Secret", 10_000, "renamed exclusion saved");
    await fsp.writeFile(path.join(b.vault, "Secret", "diary.md"), "only here\n");
    await fsp.writeFile(path.join(b.vault, "Marker 2.md"), "marker\n");
    await waitFor(() => fileExists(path.join(a.vault, "Marker 2.md")), 15_000, "Marker 2.md on A");
    expect(await fileExists(path.join(a.vault, "Secret", "diary.md"))).toBe(false);

    // A choice that cannot be saved is reported.
    await openSyncSettings(b.win);
    expect(await b.win.isChecked('.sync-settings .sync-excluded-folders input[value="Secret"]')).toBe(true);
    await b.win.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
        if (this.name === "connections") throw new Error("disk full");
        return put.apply(this, args);
      };
    });
    await b.win.click(".sync-settings input[name=sync-audio]");
    await b.win.waitForSelector(".sync-settings .sync-error:has-text('disk full')");
  });

  test("a reader can view history but not restore", async () => {
    const a = await owner({ "Shared.md": "shared text\n" });
    const link = await invite(a, "reader");
    const { b, folder } = await joinWith(link);
    await waitFor(() => fileExists(path.join(folder, "Shared.md")), 15_000, "Shared.md for the reader");
    await roleBecomes(b, "reader");

    await openNote(b.win, "Shared.md");
    await runCommand(b.win, "Open version history");
    const modal = ".modal.mod-version-history";
    await b.win.click(`${modal} .version-entry`);
    await b.win.waitForSelector(`${modal} .version-readonly:has-text('Read-only')`);
    expect(await b.win.isDisabled(`${modal} button:has-text('Restore')`)).toBe(true);
  });
});

// ----- server admin and password reset -----

describe("server admin and password reset in the app", () => {
  test("sign up with a sign-up code", async () => {
    const a = await instance();
    if (adminEmail) await logIn(a.win, adminEmail);
    else {
      await signUp(a.win, nextEmail());
      await confirmRecovery(a.win);
    }
    const admin = adminEmail!;
    const section = ".sync-settings .sync-admin";
    await a.win.waitForSelector(`${section} .setting-item-heading:has-text('Server admin')`);
    await a.win.waitForSelector(`${section} .sync-admin-users`);
    expect(await a.win.locator(`${section} .sync-admin-users th`).allTextContents()).toEqual([
      "Email",
      "Storage",
      "Quota",
      "Last active",
      "Disabled",
      "Admin",
      "",
    ]);
    // An admin cannot disable their own account.
    expect(await a.win.isDisabled(`${section} .sync-admin-user:has-text('${admin}') input[name=disabled]`)).toBe(true);
    const mode = `${section} .sync-admin-signup-mode`;
    expect(await a.win.textContent(mode)).toContain("(from the server's configuration)");
    expect(await a.win.locator(`${mode} select[name=signupMode] option`).allTextContents()).toEqual([
      "Open",
      "Only with a sign-up code or vault invite",
      "Closed",
    ]);

    try {
      await a.win.selectOption(`${mode} select[name=signupMode]`, "invite");
      await waitFor(async () => !(await a.win.textContent(mode))?.includes("(from the server's configuration)"), 10_000, "invite mode saved");

      // A new code is shown once, with Copy.
      await a.win.fill(`${section} input[name=signupCodeNote]`, "for the e2e test");
      await a.win.click(`${section} button:has-text('New sign-up code')`);
      const shown = `${section} input.sync-signup-code`;
      await a.win.waitForSelector(shown);
      const code = await a.win.inputValue(shown);
      expect(code).toMatch(/^[A-Z2-7-]{16,}$/);
      expect(await a.win.locator(`${section} .sync-signup-code-made button:has-text('Copy')`).count()).toBe(1);
      await a.win.click(`${section} .sync-signup-code-made button:has-text('Done')`);
      await a.win.waitForSelector(shown, { state: "detached" });
      expect(await a.win.locator(`${section} .sync-admin-code:has-text('for the e2e test')`).count()).toBe(1);
      expect(await a.win.content()).not.toContain(code);

      // Without a code, the sign-up form asks for one.
      const b = await instance();
      const email = nextEmail();
      await openSyncSettings(b.win);
      await b.win.fill(".sync-settings input[name=server]", server.url);
      await b.win.click(".sync-auth-mode button:has-text('Create account')");
      expect(await b.win.locator(".sync-settings input[name=signupCode]").count()).toBe(0);
      await b.win.fill(".sync-settings input[name=email]", email);
      await b.win.fill(".sync-settings input[name=password]", "e2e password long");
      await b.win.click(".sync-settings .sync-submit");
      await b.win.waitForSelector(".sync-settings .sync-error:has-text('sign-up code')");
      expect(await b.win.textContent(".sync-settings label:has(input[name=signupCode])")).toContain("Sign-up code");
      await b.win.fill(".sync-settings input[name=password]", "e2e password long");
      await b.win.fill(".sync-settings input[name=signupCode]", code);
      await b.win.click(".sync-settings .sync-submit");
      await b.win.waitForSelector(".sync-recovery-words");
      await confirmRecovery(b.win);
      // Not an admin: no admin section.
      expect(await b.win.locator(".sync-admin").count()).toBe(0);

      // The admin sees the new account and who used the code.
      await a.win.click(`${section} button:has-text('Refresh')`);
      const row = `${section} .sync-admin-user:has-text('${email}')`;
      await a.win.waitForSelector(row);
      await a.win.waitForSelector(`${section} .sync-admin-code:has-text('Used by ${email}')`);

      // A quota for B: an upload past it shows on the file's sync status.
      await a.win.fill(`${row} input[name=quotaMB]`, "1");
      await a.win.press(`${row} input[name=quotaMB]`, "Enter");
      const check = await SyncAccount.logIn(new SyncApi(server.url), admin, "e2e password long", { name: "Check", platform: "test" });
      await waitFor(async () => (await check.api.adminUsers()).find((u) => u.email === email)?.quotaMB === 1, 10_000, "quota saved");
      await fsp.writeFile(path.join(b.vault, "Big.md"), "x".repeat(1536 * 1024));
      await fsp.writeFile(path.join(b.vault, "Small.md"), "small\n");
      await b.win.click(".sync-connect button:has-text('Create remote vault')");
      await closeSettings(b.win);
      await b.win.click(".status-bar .sync-status");
      await b.win.waitForSelector(".sync-panel .sync-error-row:has-text(\"Big.md: The vault's owner has used up their storage on this server\")", { timeout: 20_000 });
      const [vaultInfo] = await (await SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" })).api.vaults();
      expect(vaultInfo).toBeDefined();

      // Disabling B asks first; cancelling changes nothing.
      const modal = ".modal.mod-confirmation";
      const disabled = async () => (await check.api.adminUsers()).find((u) => u.email === email)?.disabled;
      await a.win.click(`${row} input[name=disabled]`);
      await a.win.waitForSelector(`${modal} :text('Disable ${email}? They are signed out on every device until you enable them again.')`);
      await a.win.click(`${modal} button:has-text('Cancel')`);
      await a.win.waitForSelector(modal, { state: "detached" });
      expect(await a.win.isChecked(`${row} input[name=disabled]`)).toBe(false);
      expect(await disabled()).toBe(false);
      await a.win.click(`${row} input[name=disabled]`);
      await a.win.click(`${modal} button:has-text('Disable')`);
      await waitFor(async () => (await disabled()) === true, 10_000, "B disabled");
      // Enabling again needs no question.
      await a.win.click(`${row} input[name=disabled]`);
      await waitFor(async () => (await disabled()) === false, 10_000, "B enabled");
      expect(await a.win.locator(modal).count()).toBe(0);

      // Handed back to the server's configuration.
      await a.win.click(`${mode} button:has-text("Use the server's configuration")`);
      await waitFor(async () => (await a.win.textContent(mode))?.includes("(from the server's configuration)") ?? false, 10_000, "mode handed back");
    } finally {
      const check = await SyncAccount.logIn(new SyncApi(server.url), admin, "e2e password long", { name: "Check", platform: "test" });
      await check.api.adminUpdateSettings({ signupMode: null });
    }
  });

  test("reset a password with the recovery words", async () => {
    const email = nextEmail();
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, email);
    const words = await a.win.locator(".sync-recovery-words li").allTextContents();
    expect(words).toHaveLength(24);
    await confirmRecovery(a.win);
    await a.win.fill(".sync-connect input[name=vaultName]", "Mine");
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "A idle");

    // On another device the password is forgotten.
    const b = await instance();
    await openSyncSettings(b.win);
    await b.win.click(".sync-settings button:has-text('Forgot password?')");
    const form = ".sync-settings .sync-forgot";
    await b.win.waitForSelector(form);
    await b.win.fill(`${form} input[name=server]`, server.url);
    await b.win.fill(`${form} input[name=email]`, email);
    const typo = [...words];
    typo[5] = "notaword";
    await b.win.fill(`${form} textarea[name=recoveryWords]`, typo.join(" "));
    await b.win.fill(`${form} input[name=newPassword]`, "reset e2e password");
    await b.win.fill(`${form} input[name=repeatPassword]`, "reset e2e password");
    await b.win.click(`${form} button[type=submit]`);
    await b.win.waitForSelector(`${form} .sync-error:has-text('These recovery words do not match this account.')`);

    // Pasted as numbered lines.
    await b.win.fill(`${form} textarea[name=recoveryWords]`, words.map((w, i) => `${i + 1}. ${w}`).join("\n"));
    await b.win.fill(`${form} input[name=newPassword]`, "reset e2e password");
    await b.win.fill(`${form} input[name=repeatPassword]`, "reset e2e password");
    await b.win.click(`${form} button[type=submit]`);
    await b.win.waitForSelector(`${form} :text('Did you also lose a device?')`, { timeout: 30_000 });
    await expect(SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" })).rejects.toThrow();

    // Yes: the key replacement, with the reset password as the current one.
    await b.win.click(`${form} button:has-text('Yes')`);
    const modal = ".modal.lost-device";
    await b.win.waitForSelector(modal);
    expect(await b.win.locator(`${modal} input[name=currentPassword]`).count()).toBe(0);
    await b.win.fill(`${modal} input[name=newPassword]`, "replaced e2e password");
    await b.win.fill(`${modal} input[name=repeatPassword]`, "replaced e2e password");
    await b.win.click(`${modal} button[type=submit]`);
    await b.win.waitForSelector(`${modal} .sync-recovery-words`, { timeout: 30_000 });
    await b.win.check(`${modal} input[name=recoverySaved]`);
    await b.win.click(`${modal} .sync-continue`);
    await b.win.waitForSelector(modal, { state: "detached" });
    await b.win.waitForSelector(form, { state: "detached" });

    // Signed in here, and the vault connects.
    await b.win.waitForSelector(`.sync-settings :text('Signed in as ${email}')`);
    await b.win.click(".sync-remote-vault:has-text('Mine') button:has-text('Connect')");
    await waitFor(() => fileExists(path.join(b.vault, "Start.md")), 15_000, "Start.md on B");
    await SyncAccount.logIn(new SyncApi(server.url), email, "replaced e2e password", { name: "Check", platform: "test" });
    // The first device was signed out by the reset.
    await syncNow(a.win);
    await waitFor(async () => (await syncState(a.win)) === "signed-out", 10_000, "A signed out");
  });
});

describe("accounts and recovery words in the app", () => {
  test("delete an account and sign up again", async () => {
    const a = await instance({ "Team.md": "team\n" });
    if (adminEmail) await logIn(a.win, adminEmail);
    else {
      await signUp(a.win, nextEmail());
      await confirmRecovery(a.win);
    }
    const admin = adminEmail!;
    const check = await SyncAccount.logIn(new SyncApi(server.url), admin, "e2e password long", { name: "Check", platform: "test" });
    try {
      // The admin owns a vault with B as a member.
      await a.win.fill(".sync-connect input[name=vaultName]", "Team notes");
      await a.win.click(".sync-connect button:has-text('Create remote vault')");
      await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "admin idle");
      const link = await invite(a, "editor");
      const b = await member();
      await joinWith(link, "paste", b);
      await roleBecomes(b, "editor");

      await openSyncSettings(a.win);
      const section = ".sync-settings .sync-admin";
      // No backup was ever reported to this server: the section and the
      // panel say so.
      await a.win.waitForSelector(`${section} .sync-backup-warning:has-text('No automatic backups are set up')`);
      await closeSettings(a.win);
      await a.win.click(".status-bar .sync-status");
      await a.win.waitForSelector(".sync-panel .sync-backup-warning:has-text('No automatic backups are set up')");
      await a.win.click(".sync-panel [aria-label=Close]");
      await openSyncSettings(a.win);

      // Lowering how long deleted notes are kept asks first, with the
      // server's count of what goes.
      const form = `${section} .sync-admin-deletedRetentionDays`;
      const modal = ".modal.mod-confirmation";
      await a.win.waitForSelector(`${form} .setting-item-name:has-text('Keep deleted notes for 90 days')`);
      expect(await a.win.textContent(`${section} .sync-admin-retentionDays .setting-item-name`)).toBe("Keep old versions for 30 days");
      await a.win.fill(`${form} input[name=deletedRetentionDays]`, "60");
      await a.win.click(`${form} button:has-text('Save')`);
      await a.win.waitForSelector(`${modal} button:has-text('Lower it')`);
      expect(await a.win.textContent(`${modal} .modal-content`)).toMatch(/^The next clean-up will remove \d+ old versions? and \d+ deleted notes? \(.+\)\.$/);
      await a.win.click(`${modal} button:has-text('Cancel')`);
      await a.win.waitForSelector(modal, { state: "detached" });
      expect(await a.win.inputValue(`${form} input[name=deletedRetentionDays]`)).toBe("90");
      expect((await check.api.adminSettings()).deletedRetentionDays).toEqual({ value: 90, source: "env" });
      await a.win.fill(`${form} input[name=deletedRetentionDays]`, "60");
      await a.win.click(`${form} button:has-text('Save')`);
      await a.win.click(`${modal} button:has-text('Lower it')`);
      await a.win.waitForSelector(`${form} .setting-item-name:has-text('Keep deleted notes for 60 days')`);
      // Raising needs no question; handing back to the configuration asks.
      await a.win.click(`${form} button:has-text("Use the server's configuration")`);
      await a.win.waitForSelector(`${modal} :text("The server's configuration applies again.")`);
      await a.win.click(`${modal} button:has-text('Lower it')`);
      await a.win.waitForSelector(`${form} .setting-item-name:has-text('Keep deleted notes for 90 days')`);
      expect((await check.api.adminSettings()).deletedRetentionDays).toEqual({ value: 90, source: "env" });

      // Delete B: the dialog lists what goes and needs B's email typed.
      const row = `${section} .sync-admin-user:has-text('${b.email}')`;
      expect(await a.win.isDisabled(`${section} .sync-admin-user:has-text('${admin}') button:has-text('Delete account')`)).toBe(true);
      await a.win.click(`${row} button:has-text('Delete account')`);
      const dialog = ".modal.delete-account";
      await a.win.waitForSelector(`${dialog} .modal-title:has-text('Delete ${b.email}?')`);
      await a.win.waitForSelector(`${dialog} .delete-account-memberships`);
      expect(await a.win.textContent(`${dialog} .delete-account-vaults`)).toContain("0 vaults they own");
      expect(await a.win.textContent(`${dialog} .delete-account-devices`)).toBe("1 device, signed out");
      expect(await a.win.textContent(`${dialog} .delete-account-memberships`)).toBe("1 place in another person's vault; those vaults stay");
      expect(await a.win.textContent(dialog)).toContain("Their notes on their own devices are not touched. They can sign up again with the same email.");
      expect(await a.win.textContent(`${dialog} label`)).toContain("Type their email to confirm");
      const del = `${dialog} button:has-text('Delete account')`;
      expect(await a.win.isDisabled(del)).toBe(true);
      await a.win.fill(`${dialog} input[name=confirmEmail]`, "someone-else@example.com");
      expect(await a.win.isDisabled(del)).toBe(true);
      await a.win.fill(`${dialog} input[name=confirmEmail]`, b.email.toUpperCase());
      expect(await a.win.isDisabled(del)).toBe(false);
      await a.win.click(del);
      await a.win.waitForSelector(dialog, { state: "detached" });
      await waitFor(async () => (await a.win.locator(row).count()) === 0, 10_000, "B gone from the accounts");
      expect((await check.api.adminUsers()).some((u) => u.email === b.email)).toBe(false);

      // The admin's vault still names B, as deleted, until removed.
      await closeSettings(a.win);
      await openSyncSettings(a.win);
      const gone = ".sync-members .sync-member:has-text(\"This member's account was deleted from the server\")";
      await a.win.waitForSelector(gone);
      await a.win.click(`${gone} button:has-text('Remove')`);
      await a.win.click(`${modal} button:has-text('Remove')`);
      await waitFor(async () => (await a.win.locator(".sync-members .sync-member").count()) === 1, 15_000, "B removed from the vault");

      // B's device is signed out; the email signs up again.
      await syncNow(b.win);
      await waitFor(async () => (await syncState(b.win)) === "signed-out", 15_000, "B signed out");
      const c = await instance();
      await signUp(c.win, b.email, "another e2e password");
      await confirmRecovery(c.win);
      expect(await c.win.locator(".sync-settings .sync-reminder").count()).toBe(0);
    } finally {
      await check.api.adminUpdateSettings({ retentionDays: null, deletedRetentionDays: null });
    }
  });

  test("the recovery reminder confirms typed words and makes new ones", async () => {
    // An account that never confirmed its words, as every one from before.
    const email = nextEmail();
    const made = await SyncAccount.signUp(new SyncApi(server.url), email, "e2e password long", undefined, { name: "Check", platform: "test" });
    const a = await instance();
    await logIn(a.win, email);
    const reminder = ".sync-settings .sync-reminder";
    await a.win.waitForSelector(
      `${reminder} :text('Make sure your recovery words are saved somewhere safe. Without them and your password, the server copy of your notes cannot be recovered.')`,
    );

    // Words that are not the account's are refused.
    const other = await SyncAccount.signUp(new SyncApi(server.url), nextEmail(), "e2e password long", undefined, { name: "Check", platform: "test" });
    await a.win.click(`${reminder} button:has-text('I have them saved')`);
    await a.win.fill(".sync-confirm-words textarea[name=confirmWords]", other.recoveryWords.join(" "));
    await a.win.click(".sync-confirm-words button:has-text('Confirm')");
    await a.win.waitForSelector(".sync-recovery-reminder .sync-error:has-text('These are not your current recovery words.')");
    expect(await a.win.inputValue(".sync-confirm-words textarea[name=confirmWords]")).toBe("");
    await a.win.click(".sync-confirm-words button:has-text('Cancel')");

    // New words: the password first, with the warning, then shown once.
    await a.win.click(`${reminder} button:has-text('Make new recovery words')`);
    await a.win.waitForSelector(".sync-new-words :text('Your old recovery words will stop working.')");
    await a.win.fill(".sync-new-words input[name=newWordsPassword]", "e2e password long");
    await a.win.click(".sync-new-words button[type=submit]");
    const words = ".sync-recovery-reminder .sync-recovery-words li";
    await a.win.waitForSelector(words, { timeout: 30_000 });
    const fresh = await a.win.locator(words).allTextContents();
    expect(fresh).toHaveLength(24);
    await expect(new SyncApi(server.url).recoverStart(email, recoveryAuthKey(recoveryKeyFromWords(made.recoveryWords)))).rejects.toMatchObject({
      code: "bad_credentials",
    });
    /** The texts of every list item on the page, in order. */
    const listed = async () => (await a.win.locator("li").allTextContents()).map((t) => t.trim()).join(" ");
    expect(await listed()).toContain(fresh.join(" "));

    // Another device makes new words before these are saved: "I saved
    // them" is refused, the words go, and the start options come back.
    const elsewhere = await SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" });
    await elsewhere.recoveryReplace("e2e password long");
    await a.win.click(".sync-recovery-reminder button:has-text('I saved them')");
    await a.win.waitForSelector(".sync-recovery-reminder .sync-error:has-text('The server did not take these new words')");
    await a.win.waitForSelector(`${reminder} button:has-text('Make new recovery words')`);
    expect(await a.win.locator(`${reminder} button:has-text('I have them saved')`).count()).toBe(1);
    expect(await a.win.locator(words).count()).toBe(0);
    expect(await listed()).not.toContain(fresh.join(" "));

    // New words again, then saved.
    await a.win.click(`${reminder} button:has-text('Make new recovery words')`);
    await a.win.fill(".sync-new-words input[name=newWordsPassword]", "e2e password long");
    await a.win.click(".sync-new-words button[type=submit]");
    await a.win.waitForSelector(words, { timeout: 30_000 });
    const again = await a.win.locator(words).allTextContents();
    expect(again).toHaveLength(24);
    expect(await listed()).toContain(again.join(" "));
    await a.win.click(".sync-recovery-reminder button:has-text('I saved them')");
    await a.win.waitForSelector(".sync-words-confirmed");
    expect(await a.win.locator(words).count()).toBe(0);
    expect(await a.win.locator(reminder).count()).toBe(0);
    const confirmed = await SyncAccount.logIn(new SyncApi(server.url), email, "e2e password long", { name: "Check", platform: "test" });
    expect((await confirmed.api.me()).recoveryConfirmed).toBe(true);
    expect(await listed()).not.toContain(again.join(" "));
  });
});

// ----- a server restored from a backup -----

describe("a server restored from a backup", () => {
  test("restore: the app puts back what the restored server lost, keeping local edits", async () => {
    // A server of its own, which the restore takes back to the backup.
    const s = await startServer();
    try {
      const email = nextEmail();
      const password = "e2e password long";
      const a = await instance({ "Start.md": "start\n" });
      await openSyncSettings(a.win);
      await a.win.fill(".sync-settings input[name=server]", s.url);
      await a.win.click(".sync-auth-mode button:has-text('Create account')");
      await a.win.fill(".sync-settings input[name=email]", email);
      await a.win.fill(".sync-settings input[name=password]", password);
      await a.win.fill(".sync-settings input[name=setupCode]", s.setupCode);
      await a.win.click(".sync-settings .sync-submit");
      await a.win.waitForSelector(".sync-recovery-words");
      await confirmRecovery(a.win);
      await a.win.fill(".sync-connect input[name=vaultName]", "Kept notes");
      await a.win.click(".sync-connect button:has-text('Create remote vault')");
      await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle");
      await closeSettings(a.win);

      // The server's head for the vault, read in a session of its own (a
      // restore signs every session out).
      let check = await SyncAccount.logIn(new SyncApi(s.url), email, password, { name: "Check", platform: "test" });
      const [info] = await check.api.vaults();
      const vaultId = info!.id;
      const head = async () => (await check.api.changes(vaultId, 0, 1)).headSeq;
      const uploaded = async (after: number) => {
        await waitFor(async () => (await head()) > after && (await syncState(a.win)) === "idle", 20_000, "uploaded");
        // Settled: nothing more arrives.
        let h = await head();
        for (;;) {
          await new Promise((r) => setTimeout(r, 1000));
          const next = await head();
          if (next === h && (await syncState(a.win)) === "idle") return next;
          h = next;
        }
      };

      await fsp.writeFile(path.join(a.vault, "Before.md"), "before the backup\n");
      const atBackup = await uploaded(await head());
      const backup = await s.backup();

      // Edits the backup does not have.
      await fsp.appendFile(path.join(a.vault, "Start.md"), "edited after the backup\n");
      await fsp.writeFile(path.join(a.vault, "After.md"), "written after the backup\n");
      const beforeRestore = await uploaded(atBackup);

      await s.restore(backup);
      check = await SyncAccount.logIn(new SyncApi(s.url), email, password, { name: "Check", platform: "test" });
      const restoredHead = await head();
      // The database really went back to the older copy.
      expect(restoredHead).toBe(atBackup);
      expect(restoredHead).toBeLessThan(beforeRestore);

      // Every session was signed out by the restore.
      await syncNow(a.win);
      await waitFor(
        async () => {
          if ((await syncState(a.win)) === "signed-out") return true;
          await a.win.click(".sync-panel button:has-text('Sync now')").catch(() => {});
          return false;
        },
        30_000,
        "signed out",
      );
      // Edits made while signed out.
      await fsp.appendFile(path.join(a.vault, "Before.md"), "edited while signed out\n");
      await fsp.writeFile(path.join(a.vault, "Signed out.md"), "written while signed out\n");

      await a.win.click(".sync-panel [aria-label=Close]");
      await openSyncSettings(a.win);
      await a.win.waitForSelector(".sync-settings input[name=password]");
      await a.win.fill(".sync-settings input[name=server]", s.url);
      await a.win.fill(".sync-settings input[name=email]", email);
      await a.win.fill(".sync-settings input[name=password]", password);
      await a.win.click(".sync-settings .sync-submit");
      // Members and keys did not go back: what the restored server lost is
      // put back without asking, and nothing here is overwritten.
      await waitFor(async () => (await syncState(a.win)) === "idle", 30_000, "idle after logging in");
      await closeSettings(a.win);
      await uploaded(restoredHead);
      await a.win.click(".status-bar .sync-status");
      await a.win.waitForSelector(".sync-panel");
      expect(await a.win.locator(".sync-panel .sync-restored").count()).toBe(0);
      expect(await readText(path.join(a.vault, "Start.md"))).toBe("start\nedited after the backup\n");
      expect(await readText(path.join(a.vault, "After.md"))).toBe("written after the backup\n");

      // No local edit was lost.
      const notes = async () => {
        const out: Record<string, string> = {};
        for (const f of await fsp.readdir(a.vault)) if (f.endsWith(".md")) out[f] = (await readText(path.join(a.vault, f)))!;
        return out;
      };
      const here = await notes();
      const all = Object.values(here).join("\n");
      for (const t of ["start", "before the backup", "edited while signed out", "edited after the backup", "written after the backup", "written while signed out"]) {
        expect(all, t).toContain(t);
      }
      // And the server has them: another device of the account gets exactly
      // these notes.
      const other = await device(s, { email, password }, "Other");
      await joinRemote(other, vaultId);
      try {
        let theirs: Record<string, string> = {};
        await waitFor(
          async () => {
            await other.engine!.syncNow();
            const snap = await snapshot(other.adapter);
            theirs = Object.fromEntries(
              Object.entries(snap)
                .map(([p, t]) => [p.replace(/^\//, ""), t] as const)
                .filter(([p]) => p.endsWith(".md") && !p.includes("/")),
            );
            return JSON.stringify(Object.entries(theirs).sort()) === JSON.stringify(Object.entries(here).sort());
          },
          20_000,
          "the other device in sync",
        ).catch((e: unknown) => {
          expect(theirs).toEqual(here);
          throw e;
        });
      } finally {
        await other.engine?.stop();
      }
    } finally {
      await s.stop();
    }
  });

  test("restore after edits on two devices recovers automatically", async () => {
    const s = await startServer();
    try {
      const email = nextEmail();
      const password = "e2e password long";
      const a = await instance({ "Start.md": "start\n" });
      await openSyncSettings(a.win);
      await a.win.fill(".sync-settings input[name=server]", s.url);
      await a.win.click(".sync-auth-mode button:has-text('Create account')");
      await a.win.fill(".sync-settings input[name=email]", email);
      await a.win.fill(".sync-settings input[name=password]", password);
      await a.win.fill(".sync-settings input[name=setupCode]", s.setupCode);
      await a.win.click(".sync-settings .sync-submit");
      await a.win.waitForSelector(".sync-recovery-words");
      await confirmRecovery(a.win);
      await a.win.fill(".sync-connect input[name=vaultName]", "Two devices");
      await a.win.click(".sync-connect button:has-text('Create remote vault')");
      await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "A idle");
      await closeSettings(a.win);

      // The same account on a second device, on the same vault.
      const b = await instance();
      await openSyncSettings(b.win);
      await b.win.fill(".sync-settings input[name=server]", s.url);
      await b.win.fill(".sync-settings input[name=email]", email);
      await b.win.fill(".sync-settings input[name=password]", password);
      await b.win.click(".sync-settings .sync-submit");
      await b.win.click(".sync-remote-vault:has-text('Two devices') button:has-text('Connect')");
      await waitFor(() => fileExists(path.join(b.vault, "Start.md")), 15_000, "Start.md on B");
      await closeSettings(b.win);

      let check = await SyncAccount.logIn(new SyncApi(s.url), email, password, { name: "Check", platform: "test" });
      const [info] = await check.api.vaults();
      const head = async () => (await check.api.changes(info!.id, 0, 1)).headSeq;
      const idle = async () => (await syncState(a.win)) === "idle" && (await syncState(b.win)) === "idle";
      /** Wait until both devices hold `files` and nothing more arrives. */
      const settled = async (files: Record<string, string>) => {
        await waitFor(
          async () => {
            for (const dir of [a.vault, b.vault]) {
              for (const [f, text] of Object.entries(files)) if ((await readText(path.join(dir, f))) !== text) return false;
            }
            return idle();
          },
          30_000,
          "both devices in sync",
        );
        let h = await head();
        for (;;) {
          await new Promise((r) => setTimeout(r, 1000));
          const next = await head();
          if (next === h && (await idle())) return next;
          h = next;
        }
      };

      await fsp.writeFile(path.join(a.vault, "Before.md"), "before the backup\n");
      const atBackup = await settled({ "Start.md": "start\n", "Before.md": "before the backup\n" });
      const backup = await s.backup();

      // Both devices write after the backup, and each gets the other's.
      await fsp.appendFile(path.join(a.vault, "Start.md"), "edited on A after the backup\n");
      await fsp.writeFile(path.join(a.vault, "From A.md"), "written on A after the backup\n");
      await fsp.writeFile(path.join(b.vault, "From B.md"), "written on B after the backup\n");
      const after = {
        "Start.md": "start\nedited on A after the backup\n",
        "Before.md": "before the backup\n",
        "From A.md": "written on A after the backup\n",
        "From B.md": "written on B after the backup\n",
      };
      const beforeRestore = await settled(after);
      expect(beforeRestore).toBeGreaterThan(atBackup);

      await s.restore(backup);
      check = await SyncAccount.logIn(new SyncApi(s.url), email, password, { name: "Check", platform: "test" });
      expect(await head()).toBe(atBackup);

      // Every session was signed out by the restore.
      for (const d of [a, b]) {
        await syncNow(d.win);
        await waitFor(
          async () => {
            if ((await syncState(d.win)) === "signed-out") return true;
            await d.win.click(".sync-panel button:has-text('Sync now')").catch(() => {});
            return false;
          },
          30_000,
          "signed out",
        );
        await d.win.click(".sync-panel [aria-label=Close]");
      }

      // A log-in that fails says the server was restored.
      const logInAgain = async (w: Page, pw: string) => {
        await openSyncSettings(w);
        await w.waitForSelector(".sync-settings input[name=password]");
        await w.fill(".sync-settings input[name=server]", s.url);
        await w.fill(".sync-settings input[name=email]", email);
        await w.fill(".sync-settings input[name=password]", pw);
        await w.click(".sync-settings .sync-submit");
      };
      await logInAgain(a.win, "a password set after the backup");
      await a.win.waitForSelector(".sync-settings .sync-error:has-text('Wrong email or password.')");
      await a.win.waitForSelector(
        ".sync-settings .sync-restore-hint:has-text('This server was restored from a backup. If you changed your password since, try your earlier password.')",
      );
      await logInAgain(a.win, password);
      await waitFor(async () => (await syncState(a.win)) === "idle", 30_000, "A idle after logging in");
      expect(await a.win.locator(".sync-settings .sync-restore-hint").count()).toBe(0);
      await closeSettings(a.win);
      await logInAgain(b.win, password);
      await waitFor(async () => (await syncState(b.win)) === "idle", 30_000, "B idle after logging in");
      await closeSettings(b.win);

      // Nothing to reconnect: what the restored server lost came back from
      // both devices, and both hold every note.
      await settled(after);
      expect(await head()).toBeGreaterThan(atBackup);
      for (const d of [a, b]) {
        await d.win.click(".status-bar .sync-status");
        await d.win.waitForSelector(".sync-panel");
        expect(await d.win.locator(".sync-panel .sync-restored").count()).toBe(0);
        const notes = (await fsp.readdir(d.vault)).filter((f) => f.endsWith(".md")).sort();
        expect(notes).toEqual(Object.keys(after).sort());
      }
      // And the server has them: a new device gets exactly these notes.
      const other = await device(s, { email, password }, "Other");
      await joinRemote(other, info!.id);
      try {
        await waitFor(
          async () => {
            await other.engine!.syncNow();
            const snap = await snapshot(other.adapter);
            const theirs = Object.fromEntries(Object.entries(snap).map(([p, t]) => [p.replace(/^\//, ""), t] as const).filter(([p]) => p.endsWith(".md")));
            return JSON.stringify(Object.entries(theirs).sort()) === JSON.stringify(Object.entries(after).sort());
          },
          20_000,
          "the new device in sync",
        );
      } finally {
        await other.engine?.stop();
      }
    } finally {
      await s.stop();
    }
  });
});
