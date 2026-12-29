// End-to-end tests for the phone main screen, laid out like Obsidian's phone
// app: floating header buttons, the floating bottom bar and the tab switcher.
// Runs the desktop build in its phone layout with the native interface off
// (TESSERA_EMULATE_MOBILE=floating), Obsidian's floating style.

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
  // A long vault name, to check it is cut rather than pushed off screen.
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-phone-vault-with-a-rather-long-folder-name-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-phone-ud-"));
  for (const n of ["Alpha", "Bravo"]) await fsp.writeFile(path.join(vault, `${n}.md`), `# ${n}\n`);
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData, TESSERA_EMULATE_MOBILE: "floating" } });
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

  test("the left drawer: file list, a view switcher pill, and the vault footer", async () => {
    await openNote("Alpha");
    await win.click(".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left");
    await win.waitForSelector(".workspace-drawer.mod-left .nav-file-title");
    expect(await win.textContent(".workspace-drawer.mod-left .workspace-drawer-tab-select")).toContain("Files");
    expect(await win.textContent(".workspace-drawer.mod-left .workspace-drawer-header-info")).toBe("2 files, 0 folders");
    await win.click(".workspace-drawer.mod-left .workspace-drawer-tab-select");
    await win.click(".menu-item:has-text('Search')");
    await win.waitForSelector(".workspace-drawer.mod-left [data-type=search]");
    await win.click(".workspace-drawer.mod-left .workspace-drawer-header-icon[aria-label='Settings']");
    await win.waitForSelector(".modal.mod-settings");
  });

  test("swiping in from the left edge opens the left drawer; from the right, the right one", async () => {
    await openNote("Alpha");
    const swipe = async (from: number, to: number) => {
      await win.mouse.move(from, 450);
      await win.mouse.down();
      await win.mouse.move((from + to) / 2, 452, { steps: 4 });
      await win.mouse.move(to, 455, { steps: 4 });
      await win.mouse.up();
    };
    await swipe(4, 140);
    await win.waitForSelector(".workspace-drawer.mod-left");
    await win.mouse.click(395, 450); // the strip of note beside the drawer
    await win.waitForSelector(".workspace-drawer.mod-left", { state: "detached" });
    await swipe(408, 270);
    await win.waitForSelector(".workspace-drawer.mod-right");
  });

  test("settings: a list of sections, each opening its own page with a back button", async () => {
    await openNote("Alpha");
    await win.click(".mobile-navbar [aria-label='Menu']");
    await win.click(".menu-item:has-text('Settings')");
    await win.waitForSelector(".modal.mod-settings");
    expect(await win.textContent(".modal.mod-settings .settings-phone-title")).toBe("Settings");
    expect(await win.isVisible(".modal.mod-settings .vertical-tab-content-container")).toBe(false);
    await win.click(".modal.mod-settings .vertical-tab-nav-item:has-text('Appearance')");
    await win.waitForSelector(".modal.mod-settings .setting-item:has-text('Base color scheme')");
    expect(await win.textContent(".modal.mod-settings .settings-phone-title")).toBe("Appearance");
    await win.click(".modal.mod-settings [aria-label='Back']");
    await win.waitForSelector(".modal.mod-settings .vertical-tab-nav-item:has-text('Appearance')");
    expect(await win.isVisible(".modal.mod-settings .vertical-tab-content-container")).toBe(false);
  });

  test("sync settings fit the phone: fields go under their labels, nothing scrolls sideways", async () => {
    await openNote("Alpha");
    await win.click(".mobile-navbar [aria-label='Menu']");
    await win.click(".menu-item:has-text('Settings')");
    await win.click(".modal.mod-settings .vertical-tab-nav-item:has-text('Sync')");
    const box = ".modal.mod-settings .vertical-tab-content-container";
    await win.waitForSelector(`${box} input[type=email], ${box} input[type=text]`);
    const over = await win.$eval(box, (el) => el.scrollWidth - el.clientWidth);
    expect(over).toBeLessThanOrEqual(0);
    const name = await win.locator(`${box} .setting-item:has-text('Server address') .setting-item-info`).boundingBox();
    const field = await win.locator(`${box} .setting-item:has-text('Server address') input`).boundingBox();
    expect(field!.y).toBeGreaterThan(name!.y + name!.height - 1);
  });

  test("landscape phone: the phone layout stays, and the bar, header and drawer fit on screen", async () => {
    await win.setViewportSize({ width: 915, height: 412 });
    await openNote("Alpha");
    expect(await win.evaluate(() => document.body.classList.contains("is-phone"))).toBe(true);
    const bar = (await win.locator(".mobile-navbar").boundingBox())!;
    expect(bar.y + bar.height).toBeLessThanOrEqual(412);
    expect(bar.x).toBeGreaterThanOrEqual(0);
    expect(bar.x + bar.width).toBeLessThanOrEqual(915);
    await win.click(".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left");
    await win.waitForSelector(".workspace-drawer.mod-left .workspace-drawer-header");
    const foot = (await win.locator(".workspace-drawer.mod-left .workspace-drawer-header").boundingBox())!;
    expect(foot.y + foot.height).toBeLessThanOrEqual(412);
  });

  test("long note titles and vault names are cut with an ellipsis, not pushed off screen", async () => {
    const long = "A note with a very long title that goes on and on well past the phone width";
    await fsp.writeFile(path.join(vault, `${long}.md`), "text\n");
    await openNote("Alpha");
    await win.click(".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left");
    await win.waitForSelector(".workspace-drawer.mod-left .workspace-drawer-header-name-text");
    const name = (await win.locator(".workspace-drawer.mod-left .workspace-drawer-header-name-text").boundingBox())!;
    const settings = (await win.locator(".workspace-drawer.mod-left .workspace-drawer-header-icon[aria-label='Settings']").boundingBox())!;
    expect(name.x + name.width).toBeLessThanOrEqual(settings.x);
    const row = win.locator(`.workspace-drawer.mod-left .nav-file-title:has-text('${long.slice(0, 20)}')`);
    const drawer = (await win.locator(".workspace-drawer.mod-left").boundingBox())!;
    const r = (await row.boundingBox())!;
    expect(r.x + r.width).toBeLessThanOrEqual(drawer.x + drawer.width);
  });

  test("the empty tab has a header titled New tab, with the left sidebar button", async () => {
    await win.click(".mobile-navbar [aria-label='Open quick switcher']");
    await win.keyboard.press("Escape");
    const leaf = ".mod-root .workspace-leaf.mod-active";
    await win.waitForSelector(`${leaf} [data-type=empty] .view-header`);
    expect(await win.isVisible(`${leaf} .view-header-title:has-text('New tab')`)).toBe(true);
    await win.click(`${leaf} .view-header [aria-label='Toggle left sidebar']`);
    await win.waitForSelector(".mod-left-split");
    await win.mouse.click(395, 450);
    await win.waitForSelector(".mod-left-split", { state: "detached" });
  });

  test("a sideways swipe from the middle of the note opens a drawer too, but not with a menu open", async () => {
    await openNote("Alpha");
    const swipe = async (from: number, to: number) => {
      await win.mouse.move(from, 500);
      await win.mouse.down();
      await win.mouse.move((from + to) / 2, 502, { steps: 4 });
      await win.mouse.move(to, 505, { steps: 4 });
      await win.mouse.up();
    };
    await win.click(".mod-root .workspace-leaf.mod-active .view-header [aria-label='More options']");
    await win.waitForSelector(".menu");
    await swipe(120, 300);
    expect(await win.$(".workspace-drawer.mod-left")).toBeNull();
    await win.keyboard.press("Escape");
    await win.waitForSelector(".menu", { state: "detached" });
    await swipe(120, 300);
    await win.waitForSelector(".workspace-drawer.mod-left");
  });
});
