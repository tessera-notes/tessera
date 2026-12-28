// End-to-end tests for dialogs laid out like Obsidian's: the delete dialog's
// wording, button order, close button and "Don't ask again".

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

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-dialog-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-dialog-ud-"));
  await fsp.writeFile(path.join(vault, "Target.md"), "target\n");
  await fsp.writeFile(path.join(vault, "Linker.md"), "see [[Target]]\n");
  await fsp.writeFile(path.join(vault, "Other.md"), "other\n");
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData } });
  win = await app.firstWindow();
  await win.waitForSelector(".nav-files-container");
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

async function askDelete(name: string) {
  await win.click(`.nav-file-title:has-text('${name}')`, { button: "right" });
  await win.click(".menu-item:has-text('Delete')");
}

describe("delete dialog", () => {
  test("says where the file goes and how many links point to it; Cancel comes first", async () => {
    await askDelete("Target");
    await win.waitForSelector(".modal.mod-confirmation");
    const text = await win.textContent(".modal.mod-confirmation .modal-content");
    expect(text).toContain('Are you sure you want to delete "Target.md"?');
    expect(text).toMatch(/It will be moved to (your system trash|the vault's \.trash folder)\./);
    expect(text).toContain("There is currently 1 link pointing to this file.");
    const buttons = await win.$$eval(".modal.mod-confirmation .modal-button-container button", (els) => els.map((e) => e.textContent?.trim()));
    expect(buttons).toEqual(["Cancel", "Delete"]);
    await win.click(".modal.mod-confirmation .modal-close-button");
    await win.waitForSelector(".modal.mod-confirmation", { state: "detached" });
    expect(await fsp.readdir(vault)).toContain("Target.md");
  });

  test("Don't ask again skips the dialog next time", async () => {
    await askDelete("Target");
    await win.check(".modal.mod-confirmation input[type=checkbox]");
    await win.click(".modal.mod-confirmation button:has-text('Delete')");
    await expect.poll(() => fsp.readdir(vault)).not.toContain("Target.md");
    await askDelete("Other");
    await expect.poll(() => fsp.readdir(vault)).not.toContain("Other.md");
    expect(await win.$(".modal.mod-confirmation")).toBeNull();
  });
});
