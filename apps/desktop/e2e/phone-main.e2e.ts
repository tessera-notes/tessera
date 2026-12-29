// End-to-end tests for the phone main screen, laid out like Obsidian's phone
// app: floating header buttons, the floating bottom bar and the tab switcher.
// Runs the desktop build in its phone layout (TESSERA_EMULATE_MOBILE=1).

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

async function openNote(name: string) {
  await win.click(".mobile-navbar [aria-label='Open quick switcher']");
  await win.waitForSelector(".prompt-input");
  await win.keyboard.type(name);
  await win.waitForSelector(`.prompt .suggestion-item:has-text('${name}')`);
  await win.keyboard.press("Enter");
  await win.waitForFunction((n) => document.querySelector(".mod-root .workspace-leaf.mod-active .inline-title")?.textContent === n, name);
}

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-phone-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-phone-ud-"));
  for (const n of ["Alpha", "Bravo"]) await fsp.writeFile(path.join(vault, `${n}.md`), `# ${n}\n`);
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData, TESSERA_EMULATE_MOBILE: "1" } });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 412, height: 915 });
  await win.waitForSelector("body.is-phone");
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("phone main screen", () => {
  test("the note's header has a round sidebar button and a pill of actions; no old top bar", async () => {
    await openNote("Alpha");
    const leaf = ".mod-root .workspace-leaf.mod-active";
    expect(await win.isVisible(`${leaf} .view-header .sidebar-toggle-button.mod-left[aria-label='Toggle left sidebar']`)).toBe(true);
    expect(await win.isVisible(`${leaf} .view-header .view-actions .view-action.mod-view-mode`)).toBe(true);
    expect(await win.isVisible(`${leaf} .view-header .view-actions [aria-label='More options']`)).toBe(true);
    expect(await win.$(".mobile-top-bar")).toBeNull();
    await win.click(`${leaf} .view-header .sidebar-toggle-button.mod-left`);
    await win.waitForSelector(".mod-left-split");
  });

  test("the bottom bar has its six buttons, and hides while typing", async () => {
    await openNote("Alpha");
    const labels = await win.$$eval(".mobile-navbar .mobile-navbar-action > :first-child", (els) => els.map((e) => e.getAttribute("aria-label")));
    expect(labels).toEqual(["Navigate back", "Navigate forward", "Open quick switcher", "New tab", "Show tabs", "Menu"]);
    await win.click(".mod-root .workspace-leaf.mod-active .cm-content");
    await win.waitForSelector(".mobile-navbar", { state: "hidden" });
  });

  test("the tab count opens the tab switcher, which lists and closes tabs", async () => {
    await openNote("Alpha");
    await win.click(".mobile-navbar [aria-label='New tab']");
    await openNote("Bravo");
    expect(await win.textContent(".mobile-navbar .mobile-navbar-tabs-number")).toBe("2");
    await win.click(".mobile-navbar [aria-label='Show tabs']");
    await win.waitForSelector(".mobile-tab-switcher");
    expect(await win.$$eval(".mobile-tab-switcher .mobile-tab-title", (els) => els.map((e) => e.textContent))).toEqual(["Alpha", "Bravo"]);
    await win.click(".mobile-tab-switcher .mobile-tab:has-text('Alpha') [aria-label='Close tab']");
    await expect.poll(() => win.$$eval(".mobile-tab-switcher .mobile-tab", (els) => els.length)).toBe(1);
    await win.keyboard.press("Escape");
    await win.waitForSelector(".mobile-tab-switcher", { state: "detached" });
  });

  test("an empty tab offers New note and Go to file", async () => {
    await win.click(".mobile-navbar [aria-label='New tab']");
    const actions = await win.$$eval(".mod-root .workspace-leaf.mod-active .empty-state-action", (els) => els.map((e) => e.textContent?.trim()));
    expect(actions).toEqual(["New note", "Go to file"]);
  });

  test("editing shows the toolbar pill in Obsidian's order; its buttons run their commands; the header steps aside", async () => {
    await openNote("Alpha");
    const leaf = ".mod-root .workspace-leaf.mod-active";
    await win.click(`${leaf} .cm-line:has-text('Alpha')`);
    await win.waitForSelector(".mobile-toolbar .mobile-toolbar-options-list-container.mod-raised");
    const ids = await win.$$eval(".mobile-toolbar .mobile-toolbar-option[data-command]", (els) => els.slice(0, 7).map((e) => e.getAttribute("data-command")));
    expect(ids).toEqual(["editor:undo", "editor:redo", "editor:insert-wikilink", "editor:insert-tag", "editor:toggle-bold", "editor:toggle-italics", "editor:toggle-strikethrough"]);
    await win.waitForSelector(`${leaf} .view-header`, { state: "hidden" });
    await win.keyboard.press("End");
    await win.keyboard.press("Shift+Home");
    await win.click(".mobile-toolbar [data-command='editor:toggle-bold']");
    await expect.poll(() => fsp.readFile(path.join(vault, "Alpha.md"), "utf8"), { timeout: 5000 }).toContain("**");
  });
});
