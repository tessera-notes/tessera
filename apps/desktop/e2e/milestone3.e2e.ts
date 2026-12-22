// End-to-end tests for milestone 3.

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
const exists = (rel: string) =>
  fsp.access(path.join(vault, rel)).then(
    () => true,
    () => false,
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

async function command(name: string) {
  await win.keyboard.press("Control+p");
  await win.keyboard.type(name);
  await win.keyboard.press("Enter");
}

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-e2e3-"));
  await write("Props.md", "---\ntags: [a]\ndone: false\n---\nBody stays.\n");
});

afterEach(async () => {
  await app?.close();
  await fsp.rm(vault, { recursive: true, force: true });
});

describe("properties", () => {
  test("editing a property rewrites the block like Obsidian and keeps the body", async () => {
    await launch();
    await open("Props.md");
    await win.click('.metadata-property[data-property-key="done"] input[type=checkbox]');
    const pill = win.locator('.metadata-property[data-property-key="tags"] .multi-select-input');
    await pill.fill("b");
    await pill.press("Enter");
    await win.waitForTimeout(1500);
    expect(await read("Props.md")).toBe("---\ntags:\n  - a\n  - b\ndone: true\n---\nBody stays.\n");
  });

  test("adding a property with the command", async () => {
    await launch();
    await open("Props.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+;");
    const input = win.locator(".metadata-property-key-input[placeholder='Property name']");
    await input.fill("status");
    await input.press("Enter");
    await win.waitForTimeout(1500);
    expect(await read("Props.md")).toBe(
      "---\ntags:\n  - a\ndone: false\nstatus:\n---\nBody stays.\n",
    );
  });
});

describe("daily notes and templates", () => {
  test("today's note is created from the template", async () => {
    await write(
      ".obsidian/daily-notes.json",
      JSON.stringify({ folder: "Journal", template: "Templates/Day", format: "YYYY-MM-DD" }),
    );
    await write("Templates/Day.md", "# {{title}}\n");
    await launch();
    await command("open today's daily note");
    const d = new Date();
    const name = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    await win.waitForFunction(
      (n) =>
        document
          .querySelector(".mod-root .workspace-tab-header.is-active")
          ?.textContent?.includes(n),
      name,
    );
    expect(await read(`Journal/${name}.md`)).toBe(`# ${name}\n`);
  });

  test("insert template at the cursor", async () => {
    await write(".obsidian/templates.json", JSON.stringify({ folder: "Templates" }));
    await write("Templates/Sig.md", "-- {{title}}");
    await launch();
    await open("Props.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await command("insert template");
    await win.keyboard.type("sig");
    await win.keyboard.press("Enter");
    await win.waitForTimeout(1500);
    expect(await read("Props.md")).toBe("---\ntags: [a]\ndone: false\n---\nBody stays.\n-- Props");
    expect(await exists("Templates/Sig.md")).toBe(true);
  });
});

describe("bookmarks", () => {
  test("bookmark from the file menu, follow a rename, open from the pane", async () => {
    await write(
      ".obsidian/bookmarks.json",
      JSON.stringify({ items: [{ type: "graph", ctime: 1, title: "Kept" }] }),
    );
    await launch();
    await win.click('.nav-file-title[data-path="Props.md"]', { button: "right" });
    await win.click(".menu-item:has-text('Bookmark')");
    await win.waitForTimeout(300);
    await win.click('.nav-file-title[data-path="Props.md"]', { button: "right" });
    await win.click(".menu-item:has-text('Rename')");
    await win.locator(".nav-rename-input").fill("Renamed");
    await win.locator(".nav-rename-input").press("Enter");
    await win.waitForTimeout(500);
    const saved = JSON.parse(await read(".obsidian/bookmarks.json"));
    expect(saved.items.map((i: { type: string; path?: string }) => [i.type, i.path])).toEqual([
      ["graph", undefined],
      ["file", "Renamed.md"],
    ]);
    await win.click('[aria-label="Bookmarks"]');
    await win.click(".bookmark:has-text('Renamed')");
    await win.waitForFunction(() =>
      document
        .querySelector(".mod-root .workspace-tab-header.is-active")
        ?.textContent?.includes("Renamed"),
    );
  });
});

describe("file recovery", () => {
  test("restore the version from when the note was opened", async () => {
    await launch();
    await open("Props.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.type("oops");
    await win.waitForTimeout(1500);
    expect(await read("Props.md")).toContain("oops");
    await command("open local history");
    await win.waitForSelector(".mod-file-recovery .file-recovery-diff");
    await win.click(".mod-file-recovery button:has-text('Restore')");
    await win.click(".mod-confirmation button:has-text('Restore')");
    await win.waitForTimeout(800);
    expect(await read("Props.md")).toBe("---\ntags: [a]\ndone: false\n---\nBody stays.\n");
  });
});

describe("themes and snippets", () => {
  test("theme from appearance.json applies, snippet toggles live", async () => {
    await write(
      ".obsidian/themes/Testy/theme.css",
      ".theme-dark, .theme-light { --background-primary: rgb(1, 2, 3); }",
    );
    await write(".obsidian/themes/Testy/manifest.json", '{"name":"Testy","version":"1.0.0"}');
    await write(".obsidian/snippets/big.css", "body { --font-text-size: 21px; }");
    await write(".obsidian/appearance.json", JSON.stringify({ cssTheme: "Testy" }));
    await launch();
    const bg = () =>
      win.evaluate(() =>
        getComputedStyle(document.body).getPropertyValue("--background-primary").trim(),
      );
    await win.waitForFunction(
      () =>
        getComputedStyle(document.body).getPropertyValue("--background-primary").trim() ===
        "rgb(1, 2, 3)",
    );
    expect(await bg()).toBe("rgb(1, 2, 3)");
    await win.keyboard.press("Control+,");
    await win.click(".vertical-tab-nav-item:has-text('Appearance')");
    await win.click('.checkbox-container[aria-label="big"]');
    await win.waitForTimeout(300);
    expect(
      await win.evaluate(() =>
        getComputedStyle(document.body).getPropertyValue("--font-text-size").trim(),
      ),
    ).toBe("21px");
    expect(JSON.parse(await read(".obsidian/appearance.json"))).toEqual({
      cssTheme: "Testy",
      enabledCssSnippets: ["big"],
    });
  });
});

describe("split panes", () => {
  test("split right shows the same note, and the layout comes back after restart", async () => {
    await write("Other.md", "other");
    await launch();
    await open("Props.md");
    await command("split right");
    await win.waitForFunction(
      () =>
        document.querySelectorAll(".mod-root .workspace-split-child .workspace-tabs").length === 2,
    );
    await open("Other.md");
    const titles = () =>
      win.$$eval(
        ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-title",
        (els) => els.map((e) => e.textContent),
      );
    expect(await titles()).toEqual(["Props", "Other"]);
    await app.close();
    const saved = JSON.parse(await read(".obsidian/tessera-workspace.json"));
    expect(saved.main.children).toHaveLength(2);
    expect(await exists(".obsidian/workspace.json")).toBe(false);
    await launch();
    await win.waitForFunction(
      () =>
        document.querySelectorAll(".mod-root .workspace-split-child .workspace-tabs").length === 2,
    );
    expect(await titles()).toEqual(["Props", "Other"]);
  });

  test("linked tabs follow each other", async () => {
    await write("Other.md", "other");
    await write("Third.md", "third");
    await launch();
    await open("Props.md");
    await command("split right");
    await win.waitForTimeout(300);
    const headers = win.locator(".mod-root .workspace-tab-header");
    await headers.nth(1).click({ button: "right" });
    await win.click(".menu-item:has-text('Link with')");
    await headers.nth(0).click();
    await open("Third.md");
    await win.waitForFunction(() =>
      [
        ...document.querySelectorAll(
          ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-title",
        ),
      ].every((e) => e.textContent === "Third"),
    );
  });
});

describe("note composer and slash commands", () => {
  test("extract selection into a new note leaves a link", async () => {
    await write("Long.md", "Keep this.\nMove this line.\n");
    await launch();
    await open("Long.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.press("ArrowUp");
    await win.keyboard.press("Home");
    await win.keyboard.press("Shift+End");
    await command("extract current selection");
    await win.keyboard.type("Moved");
    await win.waitForSelector(".suggestion-item:has-text('Create new note')");
    await win.click(".suggestion-item:has-text('Create new note')");
    await win.waitForTimeout(1500);
    expect(await read("Moved.md")).toBe("Move this line.\n");
    expect(await read("Long.md")).toBe("Keep this.\n[[Moved]]\n");
  });

  test("merge into another note redirects links", async () => {
    await write("Src.md", "source text\n");
    await write("Dst.md", "dest text\n");
    await write("Ref.md", "see [[Src]]");
    await launch();
    await open("Src.md");
    await command("merge current file");
    await win.keyboard.type("Dst");
    await win.keyboard.press("Enter");
    await win.click(".mod-confirmation button:has-text('Merge')");
    await win.waitForTimeout(1500);
    expect(await read("Dst.md")).toBe("dest text\n\nsource text\n");
    expect(await read("Ref.md")).toBe("see [[Dst]]");
    expect(await exists("Src.md")).toBe(false);
  });

  test("typing / runs a command when slash commands are on", async () => {
    await write(
      ".obsidian/core-plugins.json",
      JSON.stringify({ "slash-command": true, "file-explorer": true }),
    );
    await write("S.md", "word");
    await launch();
    await open("S.md");
    await win.click(".workspace-leaf.mod-active .cm-content");
    await win.keyboard.press("Control+End");
    await win.keyboard.press("Control+a");
    await win.keyboard.type("/bold");
    await win.waitForSelector(".cm-tooltip-autocomplete li:has-text('Toggle bold')");
    await win.keyboard.press("Enter");
    await win.waitForTimeout(1500);
    expect(await read("S.md")).toBe("****");
  });
});

describe("export", () => {
  test("export to PDF writes a PDF of the note", async () => {
    const pdf = path.join(vault, "..", `tessera-e2e-${Date.now()}.pdf`);
    app = await electron.launch({
      args: [APP_DIR],
      executablePath: ELECTRON,
      env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_TEST_PDF_PATH: pdf },
    });
    win = await app.firstWindow();
    await win.waitForSelector(".nav-file-title");
    await open("Props.md");
    await command("export to pdf");
    await win.waitForFunction(
      () => document.querySelector(".notice")?.textContent?.includes("Exported"),
      undefined,
      { timeout: 15000 },
    );
    const bytes = await fsp.readFile(pdf);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(2000);
    await fsp.rm(pdf);
    expect(await win.$(".print")).toBeNull();
  });
});
