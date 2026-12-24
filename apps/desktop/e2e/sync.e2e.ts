// End-to-end tests for sync: milestone 1, and sharing (milestone 2).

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
async function owner(files: Record<string, string>): Promise<Instance> {
  const a = await instance(files);
  await signUp(a.win, nextEmail());
  await confirmRecovery(a.win);
  await a.win.fill(".sync-connect input[name=vaultName]", "Team notes");
  await a.win.click(".sync-connect button:has-text('Create remote vault')");
  await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "owner idle");
  return a;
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

/** A second user who signs up, then opens the link and picks a new folder
 * (the folder dialog answers with it). Returns the folder. */
async function joinWith(link: string, how: "paste" | "open" = "paste"): Promise<{ b: Instance; folder: string }> {
  const b = await instance();
  await signUp(b.win, nextEmail());
  await confirmRecovery(b.win);
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-joined-"));
  joinedFolders.push(folder);
  await b.app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [p] })) as unknown as typeof dialog.showOpenDialog;
  }, folder);
  if (how === "paste") {
    await b.win.fill(".sync-settings input[name=inviteLink]", link);
    await b.win.click(".sync-settings button:has-text('Join')");
  } else {
    // A second launch with the link, as the system does for tessera:// links:
    // it hands the link to the running instance and quits.
    await closeSettings(b.win);
    const { spawn } = await import("node:child_process");
    const child = spawn(ELECTRON, [APP_DIR, link], { env: { ...process.env, TESSERA_USER_DATA: b.userData }, stdio: "ignore" });
    await new Promise((r) => child.once("exit", r));
  }
  await b.win.waitForSelector(".invite-accept .invite-choose", { timeout: 15_000 });
  expect(await b.win.textContent(".invite-accept")).toContain("Team notes");
  await b.win.click(".invite-accept button:has-text('Choose folder')");
  await b.win.waitForSelector(".invite-accept", { state: "detached", timeout: 15_000 });
  await waitFor(async () => (await syncRole(b.win)) === "pending", 15_000, "pending role");
  return { b, folder };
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

    const { b, folder } = await joinWith(link);
    // Pending members read straight away and wait for the owner.
    await waitFor(() => fileExists(path.join(folder, "Start.md")), 15_000, "Start.md for the pending member");
    await syncNow(b.win);
    await b.win.waitForSelector(".sync-panel :text('Waiting for the owner to approve')");

    await syncNow(a.win);
    await syncNow(b.win);
    await waitFor(async () => (await syncRole(b.win)) === "editor", 15_000, "editor role");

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

  test("a reader cannot type in a shared note", async () => {
    const a = await owner({ "Shared.md": "shared text\n" });
    const link = await invite(a, "reader");
    const { b, folder } = await joinWith(link, "open");
    await waitFor(() => fileExists(path.join(folder, "Shared.md")), 15_000, "Shared.md for the reader");

    await openNote(b.win, "Shared.md");
    await b.win.waitForSelector(".workspace-leaf.mod-active :text('Waiting for the owner to approve your access.')");
    expect(await b.win.getAttribute(".workspace-leaf.mod-active .cm-content", "contenteditable")).toBe("false");

    await syncNow(a.win);
    await syncNow(b.win);
    await waitFor(async () => (await syncRole(b.win)) === "reader", 15_000, "reader role");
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
    await syncNow(a.win);
    await syncNow(b.win);
    await waitFor(async () => (await syncRole(b.win)) === "editor", 15_000, "editor role");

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
});
