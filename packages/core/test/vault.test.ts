import { describe, expect, test } from "vitest";
import { MemoryAdapter, normalizePath, TFile, TFolder, Vault } from "../src/index";

async function makeVault(files: Record<string, string>) {
  const adapter = new MemoryAdapter(files);
  const vault = new Vault(adapter);
  await vault.load();
  return { adapter, vault };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("normalizePath", () => {
  test("cleans separators and slashes", () => {
    expect(normalizePath("\\a//b/")).toBe("a/b");
    expect(normalizePath("")).toBe("/");
    expect(normalizePath("/")).toBe("/");
  });
});

describe("loading", () => {
  test("builds the tree and hides dot folders", async () => {
    const { vault } = await makeVault({
      "a.md": "A",
      "f/b.md": "B",
      "f/g/c.png": "x",
      ".obsidian/app.json": "{}",
      ".trash/old.md": "",
    });
    expect(
      vault
        .getFiles()
        .map((f) => f.path)
        .sort(),
    ).toEqual(["a.md", "f/b.md", "f/g/c.png"]);
    expect(
      vault
        .getMarkdownFiles()
        .map((f) => f.path)
        .sort(),
    ).toEqual(["a.md", "f/b.md"]);
    const b = vault.getFileByPath("f/b.md")!;
    expect(b.basename).toBe("b");
    expect(b.extension).toBe("md");
    expect(b.parent?.path).toBe("f");
    expect(vault.getFolderByPath("f/g")).toBeInstanceOf(TFolder);
    expect(vault.getAbstractFileByPath(".obsidian")).toBeNull();
  });
});

describe("writing", () => {
  test("modifyBinary overwrites the bytes and reports an ordinary edit", async () => {
    const vault = new Vault(new MemoryAdapter());
    await vault.load();
    const f = await vault.createBinary("a.bin", new Uint8Array([1, 2]).buffer);
    const events: string[] = [];
    vault.on("modify", (x, i) => events.push(`${x.path} ${i.external} ${!!i.fromSync}`));
    await vault.modifyBinary(f, new Uint8Array([3, 4, 5]).buffer);
    expect(new Uint8Array(await vault.readBinary(f))).toEqual(new Uint8Array([3, 4, 5]));
    expect(f.stat.size).toBe(3);
    expect(events).toEqual(["a.bin true false"]);
  });

  test("create, read, modify, events", async () => {
    const { vault } = await makeVault({});
    const events: string[] = [];
    vault.on("create", (f) => events.push(`create ${f.path}`));
    vault.on("modify", (f, i) => events.push(`modify ${f.path} ${i.external}`));
    const f = await vault.create("New/Note.md", "hi");
    expect(await vault.read(f)).toBe("hi");
    await vault.modify(f, "bye");
    expect(await vault.cachedRead(f)).toBe("bye");
    expect(events).toEqual(["create New", "create New/Note.md", "modify New/Note.md false"]);
  });

  test("create refuses duplicates, also differing only in case", async () => {
    const { vault } = await makeVault({ "Note.md": "" });
    await expect(vault.create("Note.md", "")).rejects.toThrow();
    await expect(vault.create("note.md", "")).rejects.toThrow();
  });

  test("process transforms content", async () => {
    const { vault } = await makeVault({ "a.md": "1" });
    const f = vault.getFileByPath("a.md")!;
    await vault.process(f, (d) => d + "2");
    expect(await vault.read(f)).toBe("12");
  });
});

describe("rename", () => {
  test("keeps object identity and updates children", async () => {
    const { vault } = await makeVault({ "f/a.md": "A", "f/sub/b.md": "B" });
    const folder = vault.getFolderByPath("f")!;
    const b = vault.getFileByPath("f/sub/b.md")!;
    const seen: [string, string][] = [];
    vault.on("rename", (file, old) => seen.push([old, file.path]));
    await vault.rename(folder, "g/h");
    expect(folder.path).toBe("g/h");
    expect(b.path).toBe("g/h/sub/b.md");
    expect(vault.getFileByPath("g/h/sub/b.md")).toBe(b);
    expect(vault.getAbstractFileByPath("f")).toBeNull();
    expect(await vault.read(b)).toBe("B");
    expect(seen).toEqual([["f", "g/h"]]);
  });

  test("case-only rename works", async () => {
    const { vault } = await makeVault({ "note.md": "x" });
    const f = vault.getFileByPath("note.md")!;
    await vault.rename(f, "Note.md");
    expect(f.path).toBe("Note.md");
  });

  test("refuses to overwrite or move into itself", async () => {
    const { vault } = await makeVault({ "a.md": "", "b.md": "", "f/x.md": "" });
    await expect(vault.rename(vault.getFileByPath("a.md")!, "b.md")).rejects.toThrow();
    await expect(vault.rename(vault.getFolderByPath("f")!, "f/inner")).rejects.toThrow();
  });
});

describe("delete and trash", () => {
  test("local trash keeps a copy with a unique name", async () => {
    const { vault, adapter } = await makeVault({ "a.md": "1", "f/a.md": "2" });
    await vault.trash(vault.getFileByPath("a.md")!, true);
    await vault.trash(vault.getFileByPath("f/a.md")!, false);
    expect(await adapter.read(".trash/a.md")).toBe("1");
    expect(await adapter.read(".trash/a 1.md")).toBe("2");
    expect(vault.getFiles()).toEqual([]);
  });

  test("delete folder removes children", async () => {
    const { vault } = await makeVault({ "f/a.md": "", "f/b/c.md": "" });
    await vault.delete(vault.getFolderByPath("f")!);
    expect(vault.getAllLoadedFiles().map((f) => f.path)).toEqual(["/"]);
  });
});

describe("external changes", () => {
  test("modify from another program is reported as external", async () => {
    const { vault, adapter } = await makeVault({ "a.md": "1" });
    const seen: boolean[] = [];
    vault.on("modify", (_f, i) => seen.push(i.external));
    await adapter.externalWrite("a.md", "2");
    await tick();
    await tick();
    expect(seen).toEqual([true]);
    expect(await vault.cachedRead(vault.getFileByPath("a.md")!)).toBe("2");
  });

  test("our own writes echoed by the watcher are ignored", async () => {
    const { vault, adapter } = await makeVault({ "a.md": "1" });
    const f = vault.getFileByPath("a.md")!;
    await vault.modify(f, "mine");
    const seen: boolean[] = [];
    vault.on("modify", (_f, i) => seen.push(i.external));
    await adapter.externalWrite("a.md", "mine");
    await tick();
    await tick();
    expect(seen).toEqual([]);
  });

  test("create and delete from outside", async () => {
    const { vault, adapter } = await makeVault({});
    await adapter.externalWrite("x/new.md", "n");
    await tick();
    await tick();
    await tick();
    expect(vault.getFileByPath("x/new.md")).toBeInstanceOf(TFile);
    await adapter.externalDelete("x/new.md");
    await tick();
    expect(vault.getFileByPath("x/new.md")).toBeNull();
  });

  test("hidden files are ignored", async () => {
    const { vault, adapter } = await makeVault({});
    await adapter.externalWrite(".obsidian/app.json", "{}");
    await tick();
    expect(vault.getFiles()).toEqual([]);
  });
});

describe("rescan", () => {
  test("picks up changes made while not watching", async () => {
    const adapter = new MemoryAdapter({ "a.md": "1", "b.md": "x", "f/c.md": "c" });
    const vault = new Vault(adapter);
    await vault.load();
    vault.close();
    await adapter.write("a.md", "2");
    await adapter.remove("b.md");
    await adapter.mkdir("g");
    await adapter.write("g/new.md", "n");
    await adapter.rmdir("f", true);
    const events: string[] = [];
    vault.on("create", (f) => events.push(`create ${f.path}`));
    vault.on("delete", (f) => events.push(`delete ${f.path}`));
    vault.on("modify", (f, i) => events.push(`modify ${f.path} ${i.external}`));
    await vault.rescan();
    expect(events.sort()).toEqual(
      ["create g", "create g/new.md", "delete b.md", "delete f", "modify a.md true"].sort(),
    );
    expect(
      vault
        .getFiles()
        .map((f) => f.path)
        .sort(),
    ).toEqual(["a.md", "g/new.md"]);
  });
});

describe("writeFromSync", () => {
  test("creates parents, reports a sync write, and is not echoed as external", async () => {
    const adapter = new MemoryAdapter({ "a.md": "old" });
    const vault = new Vault(adapter);
    await vault.load();
    const events: string[] = [];
    vault.on("create", (f) => events.push(`create ${f.path}`));
    vault.on("modify", (f, info) => events.push(`modify ${f.path} ${info.external} ${info.fromSync}`));

    const created = await vault.writeFromSync("deep/new/b.md", "hello");
    expect(created.path).toBe("deep/new/b.md");
    expect(await adapter.read("deep/new/b.md")).toBe("hello");
    expect(vault.getFolderByPath("deep/new")).not.toBeNull();

    await vault.writeFromSync("a.md", "new");
    expect(await vault.read(vault.getFileByPath("a.md")!)).toBe("new");
    await vault.writeFromSync("img.bin", new Uint8Array([1, 2, 3]).buffer);
    expect(new Uint8Array(await adapter.readBinary("img.bin"))).toEqual(new Uint8Array([1, 2, 3]));

    // The watcher reporting the same write afterwards is recognised as our own.
    await adapter.externalWrite("a.md", "new");
    expect(events).toEqual([
      "create deep",
      "create deep/new",
      "create deep/new/b.md",
      "modify a.md true true",
      "create img.bin",
    ]);
  });
});
