// End-to-end tests for the start page: Quick start, Create, recent vaults,
// and opening a synced vault, with no vault open at launch.

import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startServer, type TestServer } from "../../../packages/sync/test/helpers/server";
import { SyncAccount } from "../../../packages/sync/src/account";
import { SyncApi } from "../../../packages/sync/src/api";
import { createRemote, device, newUser, syncAll } from "../../../packages/sync/test/helpers/devices";

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;

let docs: string;
let userData: string;
let app: ElectronApplication;
let win: Page;

async function launch() {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), TESSERA_DOCUMENTS: docs, TESSERA_USER_DATA: userData };
  delete env["TESSERA_OPEN_VAULT"];
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 1000, height: 700 });
  await win.waitForSelector(".start-page");
}

/** Back to the start page from an open vault. */
async function switchVault() {
  await win.click("[aria-label='Open another vault']");
  await win.waitForSelector(".start-page");
}

const rowButton = (name: string) => `.start-page-row:has(.start-page-row-name:text-is('${name}')) button`;

beforeEach(async () => {
  docs = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-start-docs-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-start-ud-"));
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(docs, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("start page", () => {
  test("shows Quick start and the three rows, with the version", async () => {
    await launch();
    await expect(win.textContent(".start-page h1")).resolves.toBe("Tessera");
    expect(await win.textContent(".start-page-version")).toMatch(/^Version \d+\.\d+\.\d+$/);
    expect(await win.isVisible("button.start-page-quick:text-is('Quick start')")).toBe(true);
    const rows = await win.$$eval(".start-page-row-name", (els) => els.map((e) => e.textContent));
    expect(rows).toEqual(["Create new vault", "Open folder as vault", "Open vault from Tessera Sync"]);
    expect(await win.$$eval(".start-page-row button", (els) => els.map((e) => e.textContent))).toEqual(["Create", "Open", "Sign in"]);
    // No recent vaults yet: no list.
    expect(await win.$(".start-page-recent")).toBeNull();
  });

  test("Quick start makes Tessera Vault with its welcome note, then Tessera Vault 2", async () => {
    // A file already named like the vault: skipped, never overwritten.
    await fsp.writeFile(path.join(docs, "Tessera Vault"), "not a folder");
    await launch();
    await win.click("button.start-page-quick");
    await win.waitForSelector(".workspace-leaf.mod-active .cm-content");
    await win.waitForFunction(() =>
      document.querySelector(".mod-root .workspace-tab-header.is-active")?.textContent?.includes("Welcome"),
    );
    expect(await fsp.readFile(path.join(docs, "Tessera Vault 2", "Welcome.md"), "utf8")).toContain("# Welcome to Tessera");
    expect(await fsp.readFile(path.join(docs, "Tessera Vault"), "utf8")).toBe("not a folder");

    await switchVault();
    await win.click("button.start-page-quick");
    await win.waitForSelector(".workspace-leaf.mod-active .cm-content");
    expect((await fsp.stat(path.join(docs, "Tessera Vault 3"))).isDirectory()).toBe(true);

    // Both are in the recent list; Remove from list takes one away.
    await switchVault();
    const names = () => win.$$eval(".recent-vaults-list-item-name", (els) => els.map((e) => e.textContent));
    expect(await names()).toEqual(["Tessera Vault 3", "Tessera Vault 2"]);
    await win.hover(".recent-vaults-list-item:has-text('Tessera Vault 2')");
    await win.click(".recent-vaults-list-item:has-text('Tessera Vault 2') [aria-label='Vault options']");
    await win.click(".menu-item:has-text('Remove from list')");
    await expect.poll(names).toEqual(["Tessera Vault 3"]);
    // The folder itself stays.
    expect((await fsp.stat(path.join(docs, "Tessera Vault 2"))).isDirectory()).toBe(true);
  });

  test("Create refuses an existing folder and writes nothing into it", async () => {
    await fsp.mkdir(path.join(docs, "Old"));
    await fsp.writeFile(path.join(docs, "Old", "keep.md"), "keep");
    await launch();
    await win.click(rowButton("Create new vault"));
    await win.fill("#new-vault-name", "a/b");
    expect(await win.isDisabled(".start-page-create button[type=submit]")).toBe(true);
    expect(await win.textContent(".start-page-create .start-page-error")).toContain("/");
    await win.fill("#new-vault-name", "Old");
    await win.click(".start-page-create button[type=submit]");
    await win.waitForSelector(".start-page-create .start-page-error:has-text('already exists')");
    expect(await fsp.readdir(path.join(docs, "Old"))).toEqual(["keep.md"]);

    await win.fill("#new-vault-name", "Fresh");
    await win.click(".start-page-create button[type=submit]");
    await win.waitForSelector(".workspace-leaf.mod-active .cm-content");
    expect(await fsp.readFile(path.join(docs, "Fresh", "Welcome.md"), "utf8")).toContain("# Welcome to Tessera");
  });

  test("a recent vault whose folder is gone shows an error and can be removed", async () => {
    const gone = path.join(docs, "Gone");
    await fsp.writeFile(path.join(userData, "vaults.json"), JSON.stringify([{ path: gone, name: "Gone", lastOpened: 1 }]));
    await launch();
    await win.click(".recent-vaults-list-item:has-text('Gone')");
    await win.waitForSelector(".start-page-error:has-text('no longer exists')");
    expect(await win.$(".workspace-leaf")).toBeNull();
    await fsp.stat(gone).then(
      () => expect.unreachable("the folder must not be made"),
      () => {},
    );
  });
});

describe("recent vaults by keyboard", () => {
  test("Enter on a vault's options button opens its menu, not the vault", async () => {
    await fsp.mkdir(path.join(docs, "Kept"));
    await fsp.writeFile(path.join(userData, "vaults.json"), JSON.stringify([{ path: path.join(docs, "Kept"), name: "Kept", lastOpened: 1 }]));
    await launch();
    await win.focus(".recent-vaults-list-item [aria-label='Vault options']");
    await win.keyboard.press("Enter");
    await win.waitForSelector(".menu-item:has-text('Remove from list')");
    await new Promise((r) => setTimeout(r, 500));
    expect(await win.$(".workspace-leaf")).toBeNull();
    expect(await win.$(".start-page")).not.toBeNull();
  });
});

describe("open vault from Tessera Sync", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startServer();
    await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin password", server.setupCode, { name: "setup", platform: "test" });
  }, 120_000);
  afterAll(async () => {
    await server?.stop();
  });

  test("log in, pick the vault and a folder, and its note syncs", { timeout: 120_000 }, async () => {
    const user = await newUser(server);
    const owner = await device(server, user, "owner", { "From owner.md": "made elsewhere\n" });
    await createRemote(owner, "Team notes");
    await syncAll(owner);

    await launch();
    const folder = path.join(docs, "Team notes");
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [p] })) as unknown as typeof dialog.showOpenDialog;
    }, folder);
    await fsp.mkdir(folder);
    await win.click(rowButton("Open vault from Tessera Sync"));
    await win.fill(".remote-vault-setup input[name=server]", server.url);
    await win.click(".remote-vault-setup button[type=submit]");
    await win.fill(".remote-vault-setup input[name=email]", user.email);
    await win.fill(".remote-vault-setup input[name=password]", user.password);
    await win.click(".remote-vault-setup button[type=submit]");
    await win.click(".remote-vault-item:has-text('Team notes') button:has-text('Open')");
    await win.click(".remote-vault-setup button:has-text('Choose folder')");
    await win.waitForSelector(".nav-files-container");
    await expect
      .poll(() => fsp.readFile(path.join(folder, "From owner.md"), "utf8").catch(() => ""), { timeout: 30_000 })
      .toBe("made elsewhere\n");
    await win.waitForSelector(".remote-vault-setup", { state: "detached", timeout: 30_000 });
    await owner.engine?.stop();
  });
});
