import { describe, expect, test } from "vitest";
import {
  DEFAULT_FILE_SETTINGS,
  FileManager,
  type FileSettings,
  MemoryAdapter,
  MetadataCache,
  Vault,
} from "../src/index";

async function open(files: Record<string, string>, settings: Partial<FileSettings> = {}) {
  const adapter = new MemoryAdapter(files);
  const vault = new Vault(adapter);
  await vault.load();
  const cache = new MetadataCache(vault);
  await cache.initialize();
  const s = { ...DEFAULT_FILE_SETTINGS, alwaysUpdateLinks: true, ...settings };
  const fm = new FileManager(vault, cache, () => s);
  const read = (p: string) => adapter.read(p);
  return { vault, cache, fm, read };
}

describe("rename updates links", () => {
  test("wikilinks keep subpath, alias and escaped pipe", async () => {
    const { vault, fm, read } = await open({
      "Old.md": "x",
      "a.md": "[[Old]] [[Old#H|alias]] ![[Old]] [[old#^b]]\n\n| [[Old\\|t]] |\n|-|\n",
    });
    await fm.renameFile(vault.getFileByPath("Old.md")!, "New.md");
    expect(await read("a.md")).toBe(
      "[[New]] [[New#H|alias]] ![[New]] [[New#^b]]\n\n| [[New\\|t]] |\n|-|\n",
    );
  });

  test("markdown links keep label, encode spaces, keep angle form", async () => {
    const { vault, fm, read } = await open({
      "Old.md": "",
      "a.md": "[label](Old.md) [x](Old.md#Head%20One) [y](<Old.md>)",
    });
    await fm.renameFile(vault.getFileByPath("Old.md")!, "New Name.md");
    expect(await read("a.md")).toBe(
      "[label](New%20Name.md) [x](New%20Name.md#Head%20One) [y](<New Name.md>)",
    );
  });

  test("links that still resolve after a move are untouched", async () => {
    const { vault, fm, read } = await open({ "Note.md": "", "a.md": "[[Note]]" });
    await fm.renameFile(vault.getFileByPath("Note.md")!, "folder/Note.md");
    expect(await read("a.md")).toBe("[[Note]]");
  });

  test("path links are rewritten when a folder moves", async () => {
    const { vault, fm, read } = await open({
      "f/Note.md": "",
      "g/Note.md": "",
      "a.md": "[[f/Note]] and [[g/Note]]",
    });
    await fm.renameFile(vault.getFolderByPath("f")!, "h");
    expect(await read("a.md")).toBe("[[h/Note]] and [[g/Note]]");
  });

  test("relative links inside a moved note are fixed", async () => {
    const { vault, fm, read } = await open(
      { "a/x.md": "[[../b/y]]", "b/y.md": "", "b/x2.md": "" },
      { newLinkFormat: "relative" },
    );
    await fm.renameFile(vault.getFileByPath("a/x.md")!, "c/d/x.md");
    expect(await read("c/d/x.md")).toBe("[[../../b/y]]");
  });

  test("frontmatter links are updated with minimal edits", async () => {
    const { vault, fm, read } = await open({
      "Old.md": "",
      "a.md": '---\nrelated: "[[Old]]"\nlist:\n  - "[[Old|o]]"\nother: keep\n---\nBody [[Old]]',
    });
    await fm.renameFile(vault.getFileByPath("Old.md")!, "New.md");
    expect(await read("a.md")).toBe(
      '---\nrelated: "[[New]]"\nlist:\n  - "[[New|o]]"\nother: keep\n---\nBody [[New]]',
    );
  });

  test("other links in the file and unrelated text are byte-identical", async () => {
    const text = "Line one\r\n[[Other]] [[Old]]  \r\n\ttrailing  ";
    const { vault, fm, read } = await open({ "Old.md": "", "Other.md": "", "a.md": text });
    await fm.renameFile(vault.getFileByPath("Old.md")!, "New.md");
    expect(await read("a.md")).toBe(text.replace("[[Old]]", "[[New]]"));
  });

  test("asks before updating when the setting is off", async () => {
    const adapter = new MemoryAdapter({ "Old.md": "", "a.md": "[[Old]]" });
    const vault = new Vault(adapter);
    await vault.load();
    const cache = new MetadataCache(vault);
    await cache.initialize();
    let asked = 0;
    const fm = new FileManager(
      vault,
      cache,
      () => DEFAULT_FILE_SETTINGS,
      async (n) => {
        asked = n;
        return false;
      },
    );
    await fm.renameFile(vault.getFileByPath("Old.md")!, "New.md");
    expect(asked).toBe(1);
    expect(await adapter.read("a.md")).toBe("[[Old]]");
  });
});

describe("link generation and paths", () => {
  test("generateMarkdownLink for both formats", async () => {
    const { vault, fm } = await open({ "f/My Note.md": "", "img/p.png": "" });
    const note = vault.getFileByPath("f/My Note.md")!;
    const img = vault.getFileByPath("img/p.png")!;
    expect(fm.generateMarkdownLink(note, "a.md")).toBe("[[My Note]]");
    expect(fm.generateMarkdownLink(note, "a.md", "#H", "al")).toBe("[[My Note#H|al]]");
    expect(fm.generateMarkdownLink(img, "a.md")).toBe("![[p.png]]");
    const { fm: fm2, vault: v2 } = await open({ "f/My Note.md": "" }, { useMarkdownLinks: true });
    expect(fm2.generateMarkdownLink(v2.getFileByPath("f/My Note.md")!, "a.md")).toBe(
      "[My Note](My%20Note.md)",
    );
  });

  test("attachment folder settings", async () => {
    const { fm } = await open({ "n/note.md": "", "n/pic.png": "" }, { attachmentFolderPath: "./" });
    expect(fm.getAvailablePathForAttachment("pic.png", "n/note.md")).toBe("n/pic 1.png");
    const { fm: f2 } = await open({}, { attachmentFolderPath: "./assets" });
    expect(f2.getAvailablePathForAttachment("a.png", "n/note.md")).toBe("n/assets/a.png");
    const { fm: f3 } = await open({}, { attachmentFolderPath: "Attachments" });
    expect(f3.getAvailablePathForAttachment("a.png", "n/note.md")).toBe("Attachments/a.png");
    const { fm: f4 } = await open({});
    expect(f4.getAvailablePathForAttachment("a.png", "n/note.md")).toBe("a.png");
  });

  test("new file location", async () => {
    const { fm } = await open({ "x/a.md": "" }, { newFileLocation: "current" });
    expect(fm.getNewFileParent("x/a.md").path).toBe("x");
    const { fm: f2 } = await open({ "x/a.md": "" });
    expect(f2.getNewFileParent("x/a.md").path).toBe("/");
  });
});
