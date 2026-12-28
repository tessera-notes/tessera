// End-to-end tests for the window frame drawn like Obsidian's on Linux: the
// window buttons in the tab row, the sidebar toggles, and the setting that
// switches back to the system's frame.

import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;

let vault: string;
let userData: string;
let app: ElectronApplication;
let win: Page;

async function launch() {
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData } });
  win = await app.firstWindow();
  await win.waitForSelector(".nav-files-container");
}

const maximized = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMaximized());

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-frame-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-frame-ud-"));
  await fsp.writeFile(path.join(vault, "Note.md"), "hello\n");
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("window frame", () => {
  test("draws its own window buttons, which work", async () => {
    await launch();
    expect(await win.evaluate(() => document.body.classList.contains("is-hidden-frameless"))).toBe(true);
    for (const label of ["Minimize", "Maximize", "Close"]) {
      expect(await win.isVisible(`.titlebar-button[aria-label='${label}']`)).toBe(true);
    }
    await win.click(".titlebar-button[aria-label='Maximize']");
    await expect.poll(maximized).toBe(true);
    await win.waitForSelector(".titlebar-button[aria-label='Restore']");
    await win.click(".titlebar-button[aria-label='Restore']");
    await expect.poll(maximized).toBe(false);
  });

  test("double-clicking the empty part of the tab row toggles maximize", async () => {
    await launch();
    await win.dblclick(".mod-root .workspace-tab-header-spacer");
    await expect.poll(maximized).toBe(true);
  });

  test("sidebar toggles sit at the top corners", async () => {
    await launch();
    await win.click(".sidebar-toggle-button.mod-left[aria-label='Toggle left sidebar']");
    await win.waitForSelector(".mod-left-split", { state: "detached" });
    await win.click(".sidebar-toggle-button.mod-right[aria-label='Toggle right sidebar']");
    await win.waitForSelector(".mod-right-split");
  });

  test("the native frame setting is kept and used after a restart", async () => {
    await launch();
    await win.keyboard.press("Control+,");
    await win.click(".vertical-tab-nav-item:has-text('Appearance')");
    await win.selectOption(".setting-item:has-text('Window frame style') select", "native");
    await win.waitForSelector(".notice:has-text('Restart')");
    await app.close();
    await launch();
    expect(await win.evaluate(() => document.body.classList.contains("is-hidden-frameless"))).toBe(false);
    expect(await win.$(".titlebar-button")).toBeNull();
  });
});
