// End-to-end tests: drive the built desktop app with Playwright.
// Run with `pnpm --filter @tessera-notes/desktop test:e2e` (builds first).

import * as fsp from "node:fs/promises";
import * as os from "node:os";
import { createRequire } from "node:module";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const APP_DIR = path.resolve(__dirname, "..");
// The electron package exports the path to its binary (and downloads it on first use).
const ELECTRON = createRequire(import.meta.url)("electron") as string;

let vault: string;
let app: ElectronApplication;
let win: Page;

async function write(rel: string, text: string) {
  const full = path.join(vault, rel);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, text);
}
const read = (rel: string) => fsp.readFile(path.join(vault, rel), "utf8");

async function launch() {
  app = await electron.launch({
    args: [APP_DIR],
    executablePath: ELECTRON,
    env: { ...process.env, TESSERA_OPEN_VAULT: vault },
  });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 1200, height: 800 });
  await win.waitForSelector(".nav-file-title");
}

async function open(file: string) {
  await win.click(`.nav-file-title[data-path="${file}"]`);
  await win.waitForSelector(".workspace-leaf.mod-active .cm-content");
}

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-e2e-"));
  await write(".obsidian/app.json", '{\n  "alwaysUpdateLinks": true,\n  "keepMe": 1\n}');
  await write("Home.md", "# Home\r\n\r\nGo to [[Other]].   \r\nTrailing spaces stay.\r\n");
  await write("Other.md", "Other note\n");
  await write("Linker.md", "See [[Other|the other]] and ![[Other]].\n");
});

afterEach(async () => {
  await app?.close();
  await fsp.rm(vault, { recursive: true, force: true });
});

describe("desktop app", () => {
  test("opening and closing notes never changes their bytes", async () => {
    const before = await fsp.readFile(path.join(vault, "Home.md"));
    await launch();
    await open("Home.md");
    await win.keyboard.press("Control+e");
    await win.waitForTimeout(300);
    await win.keyboard.press("Control+e");
    await open("Other.md");
    await win.waitForTimeout(1500);
    await app.close();
    expect(await fsp.readFile(path.join(vault, "Home.md"))).toEqual(before);
    expect(await read(".obsidian/app.json")).toBe(
      '{\n  "alwaysUpdateLinks": true,\n  "keepMe": 1\n}',
    );
  });

  test("typing saves to disk", async () => {
    await launch();
    await open("Other.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.type("Typed in Tessera");
    await win.waitForTimeout(1800);
    expect(await read("Other.md")).toBe("Other note\nTyped in Tessera");
  });

  test("clicking a link in reading view opens the note", async () => {
    await launch();
    await open("Home.md");
    await win.keyboard.press("Control+e");
    await win.click(".markdown-preview-view a.internal-link");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Other"),
    );
  });

  test("renaming in the explorer updates links in other notes", async () => {
    await launch();
    await win.click('.nav-file-title[data-path="Other.md"]', { button: "right" });
    await win.click(".menu-item:has-text('Rename')");
    const input = win.locator(".nav-rename-input");
    await input.fill("Renamed");
    await input.press("Enter");
    await win.waitForSelector('.nav-file-title[data-path="Renamed.md"]');
    await win.waitForTimeout(500);
    expect(await read("Home.md")).toBe(
      "# Home\r\n\r\nGo to [[Renamed]].   \r\nTrailing spaces stay.\r\n",
    );
    expect(await read("Linker.md")).toBe("See [[Renamed|the other]] and ![[Renamed]].\n");
  });

  test("a change made by another program shows up in the open note", async () => {
    await launch();
    await open("Other.md");
    await write("Other.md", "Changed outside\n");
    await win.waitForFunction(
      () =>
        document
          .querySelector(".workspace-leaf.mod-active .cm-content")
          ?.textContent?.includes("Changed outside"),
      undefined,
      { timeout: 5000 },
    );
  });
});

describe("closing", () => {
  test("edits typed just before closing the window are saved", async () => {
    await launch();
    await open("Other.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.type("last words");
    await app.close();
    expect(await read("Other.md")).toBe("Other note\nlast words");
  });
});
