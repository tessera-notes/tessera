// End-to-end tests for milestone 2: commands, switcher, sidebars, search, previews, autocomplete.

import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const APP_DIR = path.resolve(__dirname, "..");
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
const activeTab = () =>
  win.evaluate(() =>
    document.querySelector(".mod-root .workspace-tab-header.is-active")?.textContent?.trim(),
  );

async function launch() {
  app = await electron.launch({
    args: [APP_DIR],
    executablePath: ELECTRON,
    env: { ...process.env, TESSERA_OPEN_VAULT: vault },
  });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 1300, height: 800 });
  await win.waitForSelector(".nav-file-title");
}

async function open(file: string) {
  await win.click(`.nav-file-title[data-path="${file}"]`);
  await win.waitForSelector(".workspace-leaf.mod-active .cm-content");
}

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-e2e2-"));
  await write(
    "Alpha.md",
    "---\nstatus: draft\naliases: [First letter]\n---\n# Alpha\n\nAlpha links to [[Beta]]. #greek/letter\n",
  );
  await write("Beta.md", "# Beta\n\nMentions Alpha without a link.\n\n## Details\nmore\n");
  await write("Gamma.md", "Gamma has #todo and status words.\n");
});

afterEach(async () => {
  await app?.close();
  await fsp.rm(vault, { recursive: true, force: true });
});

describe("milestone 2", () => {
  test("command palette runs a command", async () => {
    await launch();
    await open("Alpha.md");
    await win.keyboard.press("Control+p");
    await win.keyboard.type("reading view");
    await win.keyboard.press("Enter");
    await win.waitForSelector(
      '.workspace-leaf.mod-active .workspace-leaf-content[data-mode="preview"]',
    );
  });

  test("quick switcher finds by alias and creates missing notes", async () => {
    await launch();
    await win.keyboard.press("Control+o");
    await win.keyboard.type("first letter");
    await win.keyboard.press("Enter");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Alpha"),
    );
    await win.keyboard.press("Control+o");
    await win.keyboard.type("Delta");
    await win.keyboard.press("Enter");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Delta"),
    );
    expect(await read("Delta.md")).toBe("");
  });

  test("backlinks show linked and unlinked mentions, and Link links one", async () => {
    await launch();
    await open("Alpha.md");
    await win.click('[aria-label="Toggle right sidebar"]');
    await win.click(".backlink-section-title >> text=Unlinked mentions");
    await win.waitForSelector(".search-result-hover-button", { state: "attached" });
    await win.hover(".search-result-file-match:has(.search-result-hover-button)");
    await win.click(".search-result-hover-button");
    await win.waitForTimeout(500);
    expect(await read("Beta.md")).toBe(
      "# Beta\n\nMentions [[Alpha]] without a link.\n\n## Details\nmore\n",
    );
    await open("Beta.md");
    await win.waitForSelector(".backlink-pane .search-result-file-title:has-text('Alpha')");
  });

  test("search pane uses Obsidian syntax", async () => {
    await launch();
    await win.keyboard.press("Control+Shift+F");
    await win.keyboard.type("tag:#greek OR [status:draft] -gamma");
    await win.waitForTimeout(700);
    const files = await win.$$eval(
      ".search-result-container .search-result-file-title .tree-item-inner",
      (els) => els.map((e) => e.textContent),
    );
    expect(files).toEqual(["Alpha"]);
  });

  test("hotkeys.json overrides default hotkeys", async () => {
    await write(
      ".obsidian/hotkeys.json",
      JSON.stringify({ "switcher:open": [{ modifiers: ["Mod", "Shift"], key: "O" }] }),
    );
    await launch();
    await win.keyboard.press("Control+o");
    await win.waitForTimeout(300);
    expect(await win.$(".prompt")).toBeNull();
    await win.keyboard.press("Control+Shift+o");
    await win.waitForSelector(".prompt");
  });

  test("back and forward move through opened notes", async () => {
    await launch();
    await open("Alpha.md");
    await open("Beta.md");
    await win.keyboard.press("Control+Alt+ArrowLeft");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Alpha"),
    );
    await win.keyboard.press("Control+Alt+ArrowRight");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Beta"),
    );
    expect(await activeTab()).toContain("Beta");
  });

  test("hovering a link in reading view shows a preview", async () => {
    await launch();
    await open("Alpha.md");
    await win.keyboard.press("Control+e");
    await win.hover(".markdown-preview-view a.internal-link");
    await win.waitForSelector(".hover-popover h2:has-text('Details')");
  });

  test("typing # suggests tags from the vault", async () => {
    await launch();
    await open("Gamma.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.type(" #gre");
    await win.waitForSelector(".cm-tooltip-autocomplete li:has-text('greek/letter')");
    await win.keyboard.press("Enter");
    await win.waitForTimeout(1500);
    expect(await read("Gamma.md")).toBe("Gamma has #todo and status words.\n #greek/letter ");
  });

  test("outline jumps to a heading", async () => {
    await launch();
    await open("Beta.md");
    await win.click('[aria-label="Toggle right sidebar"]');
    await win.click('.workspace-tab-header[aria-label="Outline"]');
    await win.click(".outline-pane .tree-item-inner:has-text('Details')");
    const line = await win.evaluate(() => {
      const node = document.getSelection()?.anchorNode;
      const el = node instanceof Element ? node : node?.parentElement;
      return el?.closest(".cm-line")?.textContent;
    });
    expect(line).toContain("Details");
  });
});
