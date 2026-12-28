// End-to-end tests for the note header, laid out like Obsidian's: back and
// forward, the title (click to rename), the reading view button and the
// "More options" menu.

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

const HEADER = ".mod-root .workspace-leaf.mod-active .view-header";
const title = () => win.textContent(`${HEADER} .view-header-title`);
const POLL = { timeout: 5000 };
const back = `${HEADER} [aria-label='Navigate back']`;
const forward = `${HEADER} [aria-label='Navigate forward']`;

async function open(name: string) {
  await win.click(`.nav-file-title:has-text('${name}')`);
  await expect.poll(title, POLL).toBe(name);
}

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-header-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-header-ud-"));
  for (const n of ["Alpha", "Bravo", "Charlie"]) await fsp.writeFile(path.join(vault, `${n}.md`), `# ${n}\n`);
  app = await electron.launch({ args: [APP_DIR], executablePath: ELECTRON, env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData } });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 1280, height: 800 });
  await win.waitForSelector(".nav-files-container");
});
afterEach(async () => {
  await app?.close().catch(() => {});
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("note header", () => {
  test("back and forward move through the tab's history", async () => {
    await open("Alpha");
    expect(await win.getAttribute(back, "aria-disabled")).toBe("true");
    await open("Bravo");
    await open("Charlie");
    await win.click(back);
    await win.click(back);
    await expect.poll(title, POLL).toBe("Alpha");
    expect(await win.getAttribute(back, "aria-disabled")).toBe("true");
    await win.click(forward);
    await expect.poll(title, POLL).toBe("Bravo");
  });

  test("a file renamed from the header title keeps its place in the history; a deleted one is skipped", async () => {
    await open("Alpha");
    await open("Bravo");
    await win.click(`${HEADER} .view-header-title`);
    await win.keyboard.press("Control+a");
    await win.keyboard.type("Bravo renamed");
    await win.keyboard.press("Enter");
    await expect.poll(() => fsp.readdir(vault)).toContain("Bravo renamed.md");
    await open("Charlie");
    await win.click(back);
    await expect.poll(title, POLL).toBe("Bravo renamed");
    await win.click(forward);
    await expect.poll(title, POLL).toBe("Charlie");
    await fsp.rm(path.join(vault, "Bravo renamed.md"));
    await win.waitForSelector(".nav-file-title:has-text('Bravo renamed')", { state: "detached" });
    await win.click(back);
    await expect.poll(title, POLL).toBe("Alpha");
  });

  test("the book icon switches to reading view and back", async () => {
    await open("Alpha");
    await win.click(`${HEADER} .view-action.mod-view-mode`);
    await win.waitForSelector(".mod-root .workspace-leaf.mod-active .markdown-reading-view .markdown-preview-view h1");
    expect(await win.getAttribute(`${HEADER} .view-action.mod-view-mode`, "aria-label")).toContain("Click to edit");
    await win.click(`${HEADER} .view-action.mod-view-mode`);
    expect(await win.getAttribute(`${HEADER} .view-action.mod-view-mode`, "aria-label")).toContain("Click to read");
  });

  test("More options lists the file's actions", async () => {
    await open("Alpha");
    await win.click(`${HEADER} .view-action[aria-label='More options']`);
    const items = await win.$$eval(".menu .menu-item-title", (els) => els.map((e) => e.textContent));
    for (const item of ["Read", "Source mode", "Copy path", "Reveal file in navigation", "Rename...", "Delete file"]) expect(items).toContain(item);
  });

  test("Escape while editing the header title cancels the rename", async () => {
    await open("Alpha");
    await win.click(`${HEADER} .view-header-title`);
    await win.keyboard.press("Control+a");
    await win.keyboard.type("Changed");
    await win.keyboard.press("Escape");
    await win.click(`.nav-file-title:has-text('Bravo')`);
    await new Promise((r) => setTimeout(r, 500));
    expect((await fsp.readdir(vault)).sort()).toEqual(["Alpha.md", "Bravo.md", "Charlie.md"]);
  });
});
