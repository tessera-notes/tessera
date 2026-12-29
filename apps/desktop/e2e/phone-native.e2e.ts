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
    expect(m.x).toBeGreaterThan(150);
    expect(m.x + m.width).toBeLessThanOrEqual(412);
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
    await win.click(".mobile-navbar [aria-label='Open quick switcher']");
    await win.keyboard.press("Escape");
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
});
