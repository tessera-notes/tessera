// End-to-end tests for update checks, against a local stand-in for GitHub's
// releases API (TESSERA_UPDATE_URL, dev only).

import * as fsp from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;
const RELEASE = { tag_name: "v9.9.9", html_url: "https://github.com/tessera-notes/tessera/releases/tag/v9.9.9", draft: false, prerelease: false };

let server: http.Server;
let url: string;
let hits = 0;
let vault: string;
let userData: string;
let app: ElectronApplication;
let win: Page;

async function launch() {
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData, TESSERA_UPDATE_URL: url } });
  win = await app.firstWindow();
  await win.waitForSelector(".workspace");
}

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify(RELEASE));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/latest`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(async () => {
  hits = 0;
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-upd-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-upd-ud-"));
  await fsp.writeFile(path.join(vault, "Alpha.md"), "# Alpha\n");
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("update checks", () => {
  test("a newer release shows a notice with Download", async () => {
    await launch();
    await win.waitForSelector(".notice:has-text('Tessera 9.9.9 is available')");
    expect(await win.isVisible(".notice button:has-text('Download')")).toBe(true);
  });

  test("turned off in About, nothing is checked, also after a restart; Check now still works", async () => {
    await launch();
    await win.waitForSelector(".notice:has-text('Tessera 9.9.9 is available')");
    await win.keyboard.press("Control+,");
    await win.click(".modal.mod-settings .vertical-tab-nav-item:has-text('About')");
    const toggle = win.locator(".modal.mod-settings .setting-item:has-text('Check for updates automatically') .checkbox-container");
    expect(await toggle.getAttribute("class")).toContain("is-enabled");
    await toggle.click();
    await app.close();
    hits = 0;
    await launch();
    await win.waitForTimeout(1500);
    expect(hits).toBe(0);
    expect(await win.$(".notice:has-text('is available')")).toBeNull();
    await win.keyboard.press("Control+,");
    await win.click(".modal.mod-settings .vertical-tab-nav-item:has-text('About')");
    await win.click(".modal.mod-settings button:has-text('Check now')");
    await win.waitForSelector(".modal.mod-settings :text('Tessera 9.9.9 is available')");
    expect(hits).toBe(1);
  });
});
