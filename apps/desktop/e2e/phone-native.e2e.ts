// End-to-end tests for the phone layout with the native interface on (the
// default, as in Obsidian's Android app): Android-style header, the tabs and
// search pill with a New note button, the drawer, popup menus and settings.

import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;
const LEAF = ".mod-root .workspace-leaf.mod-active";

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
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-native-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-native-ud-"));
  for (const n of ["Alpha", "Bravo"]) await fsp.writeFile(path.join(vault, `${n}.md`), `# ${n}\n`);
  // Written before the app starts, so the quick switcher always knows it.
  const lines = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join("\n\n");
  await fsp.writeFile(path.join(vault, "Long.md"), `${lines}\n\nThe last line\n`);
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

describe("phone, native interface", () => {
  test("is on by default; the header has the two sidebar buttons and More options, no reading view button", async () => {
    await openNote("Alpha");
    expect(await win.evaluate(() => document.body.classList.contains("mod-native-ui"))).toBe(true);
    const labels = await win.$$eval(`${LEAF} .view-header button:visible, ${LEAF} .view-header .clickable-icon:visible`, (els) =>
      [...new Set(els.map((e) => e.getAttribute("aria-label")))],
    );
    expect(labels).toEqual(["Toggle left sidebar", "More options", "Toggle right sidebar"]);
    await win.click(`${LEAF} .view-header [aria-label='Toggle right sidebar']`);
    await win.waitForSelector(".mod-right-split");
  });

  test("More options opens a popup next to the button, not a bottom sheet", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .view-header [aria-label='More options']`);
    await win.waitForSelector(".menu .menu-item:has-text('Read')");
    // The menu settles once its icons have loaded.
    await win.waitForFunction(() => document.querySelector(".menu")!.getBoundingClientRect().right <= innerWidth - 8);
    const m = (await win.locator(".menu").boundingBox())!;
    // Anchored to the button, as Android popups are: 8 px above its top.
    const button = (await win.locator(`${LEAF} .view-header [aria-label='More options']`).boundingBox())!;
    expect(Math.abs(m.y - (button.y - 8))).toBeLessThanOrEqual(1);
    // At the right, 8 px from the screen edge (its width follows the fonts).
    expect(Math.abs(m.x + m.width - (412 - 8))).toBeLessThanOrEqual(1);
    expect(m.x).toBeGreaterThan(0);
  });

  test("the bottom has the tabs and search pill and a New note button, and no back or forward", async () => {
    await openNote("Alpha");
    const labels = await win.$$eval(".mobile-navbar button", (els) => els.map((e) => e.getAttribute("aria-label")));
    expect(labels).toEqual(["Show tab overview", "Open quick switcher", "New note"]);
    expect(await win.textContent(".mobile-navbar [aria-label='Show tab overview']")).toContain("1");
    const fab = (await win.locator(".mobile-navbar [aria-label='New note']").boundingBox())!;
    expect(Math.round(fab.width)).toBe(56);
    expect(fab.x + fab.width).toBeGreaterThan(380);
    await win.click(".mobile-navbar [aria-label='New note']");
    await win.waitForFunction(() => document.querySelector(".mod-root .workspace-leaf.mod-active .inline-title")?.textContent === "Untitled");
  });

  test("the drawer has the vault name at the top; Files, More options and Settings at the bottom", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .view-header [aria-label='Toggle left sidebar']`);
    await win.waitForSelector(".workspace-drawer.mod-left .workspace-drawer-vault-name");
    const name = (await win.locator(".workspace-drawer.mod-left .workspace-drawer-vault-name").boundingBox())!;
    expect(name.y).toBeLessThan(120);
    const gear = (await win.locator(".workspace-drawer.mod-left .workspace-drawer-tab-bar [aria-label='Settings']").boundingBox())!;
    expect(gear.y).toBeGreaterThan(700);
    await win.click(".workspace-drawer.mod-left .workspace-drawer-tab-menu");
    await win.click(".menu-item:has-text('Command palette')");
    await win.waitForSelector(".prompt-input");
  });

  test("settings open as a full page; Interface has the switch, and turning it off brings back the floating bar", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .view-header [aria-label='Toggle left sidebar']`);
    await win.click(".workspace-drawer.mod-left [aria-label='Settings']");
    await win.waitForSelector(".modal.mod-settings");
    expect(Math.round((await win.locator(".modal.mod-settings").boundingBox())!.y)).toBe(0);
    await win.click(".modal.mod-settings .vertical-tab-nav-item:has-text('Interface')");
    const toggle = win.locator(".modal.mod-settings .setting-item:has-text('Native interface') .checkbox-container");
    expect(await toggle.getAttribute("class")).toContain("is-enabled");
    await toggle.click();
    await win.waitForFunction(() => !document.body.classList.contains("mod-native-ui"));
    await win.click(".modal.mod-settings [aria-label='Close']");
    await win.waitForSelector(".mobile-navbar [aria-label='Navigate back']");
  });

  test("the empty tab has a header titled New tab, with the left sidebar button", async () => {
    await win.waitForSelector(".mobile-navbar");
    const leaf = ".mod-root .workspace-leaf.mod-active";
    await win.waitForSelector(`${leaf} [data-type=empty] .view-header`);
    expect(await win.isVisible(`${leaf} .view-header-title:has-text('New tab')`)).toBe(true);
    await win.click(`${leaf} .view-header [aria-label='Toggle left sidebar']`);
    await win.waitForSelector(".mod-left-split");
    await win.mouse.click(395, 450);
    await win.waitForSelector(".mod-left-split", { state: "detached" });
    await win.click(`${leaf} .view-header [aria-label='Toggle right sidebar']`);
    await win.waitForSelector(".mod-right-split");
  });

  test("Android back closes the open menu first, and leaves the note alone", async () => {
    await openNote("Alpha");
    await openNote("Bravo");
    await win.click(`${LEAF} .view-header [aria-label='More options']`);
    await win.waitForSelector(".menu");
    expect(await win.evaluate(() => (window as unknown as { tesseraBack: () => boolean }).tesseraBack())).toBe(true);
    await win.waitForSelector(".menu", { state: "detached" });
    expect(await win.textContent(`${LEAF} .inline-title`)).toBe("Bravo");
  });

  test("Android back closes a confirmation before anything else", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .view-header [aria-label='More options']`);
    await win.click(".menu-item:has-text('Delete file')");
    await win.waitForSelector(".modal-container .mod-confirm, .modal-container button:has-text('Delete')");
    expect(await win.evaluate(() => (window as unknown as { tesseraBack: () => boolean }).tesseraBack())).toBe(true);
    await win.waitForSelector(".modal-container button:has-text('Delete')", { state: "detached" });
  });

  test("settings opened from the drawer: back closes settings, and the drawer is already closed", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .view-header [aria-label='Toggle left sidebar']`);
    await win.click(".workspace-drawer.mod-left .workspace-drawer-tab-bar [aria-label='Settings']");
    await win.waitForSelector(".modal.mod-settings");
    expect(await win.$(".mod-left-split")).toBeNull();
    expect(await win.evaluate(() => (window as unknown as { tesseraBack: () => boolean }).tesseraBack())).toBe(true);
    await win.waitForSelector(".modal.mod-settings", { state: "detached" });
  });

  test("the end of a long note scrolls clear of the bottom bar, editing and reading", async () => {
    await openNote("Long");
    const clear = async (scroller: string, last: string) => {
      await win.evaluate((s) => { const el = document.querySelector(s)!; el.scrollTop = el.scrollHeight; }, scroller);
      await win.waitForTimeout(300);
      const end = (await win.locator(last).last().boundingBox())!;
      const bar = (await win.locator(".mobile-navbar-pill").boundingBox())!;
      return end.y + end.height <= bar.y;
    };
    expect(await clear(`${LEAF} .view-content`, `${LEAF} .cm-line:has-text('The last line')`)).toBe(true);
    await win.click(`${LEAF} .view-header [aria-label='More options']`);
    await win.click(".menu-item:has-text('Read')");
    await win.waitForSelector(`${LEAF} .markdown-preview-view p:has-text('The last line')`);
    expect(await clear(`${LEAF} .view-content`, `${LEAF} .markdown-preview-view p:has-text('The last line')`)).toBe(true);
  });

  test("a tablet stays a tablet while the keyboard shrinks the window", async () => {
    await win.setViewportSize({ width: 800, height: 1280 });
    await win.waitForFunction(() => !document.body.classList.contains("is-phone"));
    await win.setViewportSize({ width: 800, height: 520 });
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => document.body.classList.contains("is-phone"))).toBe(false);
  });

  test("closing the keyboard lets go of the editor, so the header and bottom bar come back", async () => {
    await openNote("Alpha");
    await win.click(`${LEAF} .cm-content`);
    await win.setViewportSize({ width: 412, height: 560 });
    await win.waitForFunction(() => document.body.classList.contains("is-keyboard-open"));
    expect(await win.isVisible(".mobile-navbar")).toBe(false);
    await win.setViewportSize({ width: 412, height: 915 });
    await win.waitForFunction(() => !document.body.classList.contains("is-keyboard-open"));
    await win.waitForSelector(".mobile-navbar", { state: "visible" });
    expect(await win.isVisible(`${LEAF} .view-header [aria-label='Toggle left sidebar']`)).toBe(true);
  });
});
