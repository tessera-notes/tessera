import { describe, expect, test } from "vitest";
import { MemoryAdapter, MetadataCache, Vault } from "../src/index";
import { loadFixture } from "./helpers/fixture";

async function open(adapter: MemoryAdapter) {
  const vault = new Vault(adapter);
  await vault.load();
  const cache = new MetadataCache(vault);
  await cache.initialize();
  return { vault, cache };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("link resolution (links-vault fixture)", () => {
  test("Home.md", async () => {
    const { cache } = await open(loadFixture("links-vault"));
    const dest = (lp: string) => cache.getFirstLinkpathDest(lp, "Home.md")?.path ?? null;
    expect(dest("Note")).toBe("Note.md");
    expect(dest("note")).toBe("Note.md");
    expect(dest("Alpha/Plan")).toBe("Projects/Alpha/Plan.md");
    expect(dest("Projects/Alpha/Plan")).toBe("Projects/Alpha/Plan.md");
    expect(dest("Note.md")).toBe("Note.md");
    expect(dest("pic.png")).toBe("Img/pic.png");
    expect(dest("Same")).toBe("B/Same.md");
    expect(dest("Missing")).toBeNull();
    expect(dest("")).toBe("Home.md");
  });

  test("Folder/Linker.md", async () => {
    const { cache } = await open(loadFixture("links-vault"));
    const dest = (lp: string) => cache.getFirstLinkpathDest(lp, "Folder/Linker.md")?.path ?? null;
    expect(dest("Note")).toBe("Note.md");
    expect(dest("../Note")).toBe("Note.md");
    expect(dest("B/Same")).toBe("B/Same.md");
  });

  test("resolved and unresolved link maps", async () => {
    const { cache } = await open(loadFixture("links-vault"));
    expect(cache.resolvedLinks["Home.md"]).toEqual({
      "Note.md": 4,
      "Projects/Alpha/Plan.md": 3,
      "Img/pic.png": 1,
      "B/Same.md": 1,
    });
    expect(cache.unresolvedLinks["Home.md"]).toEqual({ Missing: 1 });
  });
});

describe("cache updates", () => {
  test("creating a missing note resolves links to it", async () => {
    const { vault, cache } = await open(new MemoryAdapter({ "a.md": "[[b]]" }));
    expect(cache.unresolvedLinks["a.md"]).toEqual({ b: 1 });
    await vault.create("b.md", "");
    await tick();
    expect(cache.resolvedLinks["a.md"]).toEqual({ "b.md": 1 });
    expect(cache.getBacklinkSources(vault.getFileByPath("b.md")!)).toEqual({ "a.md": 1 });
  });

  test("modify reparses", async () => {
    const { vault, cache } = await open(new MemoryAdapter({ "a.md": "", "b.md": "" }));
    await vault.modify(vault.getFileByPath("a.md")!, "[[b]] #tag");
    await tick();
    expect(cache.getCache("a.md")?.tags?.[0]?.tag).toBe("#tag");
    expect(cache.resolvedLinks["a.md"]).toEqual({ "b.md": 1 });
  });

  test("rename and delete keep maps consistent", async () => {
    const { vault, cache } = await open(new MemoryAdapter({ "a.md": "[[b]]", "b.md": "x" }));
    await vault.rename(vault.getFileByPath("a.md")!, "f/a2.md");
    expect(cache.getCache("f/a2.md")).not.toBeNull();
    expect(cache.resolvedLinks["f/a2.md"]).toEqual({ "b.md": 1 });
    await vault.delete(vault.getFileByPath("b.md")!);
    expect(cache.unresolvedLinks["f/a2.md"]).toEqual({ b: 1 });
  });
});

describe("fileToLinktext", () => {
  test("shortest, relative, absolute", async () => {
    const { vault, cache } = await open(loadFixture("links-vault"));
    const plan = vault.getFileByPath("Projects/Alpha/Plan.md")!;
    const same = vault.getFileByPath("Deep/A/Same.md")!;
    expect(cache.fileToLinktext(plan, "Home.md")).toBe("Plan");
    expect(cache.fileToLinktext(same, "Home.md")).toBe("Deep/A/Same");
    expect(cache.fileToLinktext(plan, "Folder/Linker.md", true, "relative")).toBe(
      "../Projects/Alpha/Plan",
    );
    expect(cache.fileToLinktext(plan, "Home.md", false, "absolute")).toBe("Projects/Alpha/Plan.md");
    expect(cache.fileToLinktext(vault.getFileByPath("Img/pic.png")!, "Home.md")).toBe("pic.png");
  });
});

describe("persisted cache", () => {
  class MemStore {
    data = new Map<string, import("../src/index").StoredMetadata>();
    async load() {
      return new Map(this.data);
    }
    async save(entries: Map<string, import("../src/index").StoredMetadata | null>) {
      for (const [k, v] of entries) {
        if (v) this.data.set(k, v);
        else this.data.delete(k);
      }
    }
  }

  test("unchanged files are not read again; changed and removed ones are handled", async () => {
    const adapter = new MemoryAdapter({ "a.md": "[[b]]", "b.md": "#x", "c.md": "gone soon" });
    const store = new MemStore();
    const v1 = new Vault(adapter);
    await v1.load();
    const c1 = new MetadataCache(v1, { store });
    await c1.initialize();
    await c1.flush();
    expect([...store.data.keys()].sort()).toEqual(["a.md", "b.md", "c.md"]);

    await adapter.write("b.md", "#y");
    await adapter.remove("c.md");
    const v2 = new Vault(adapter);
    await v2.load();
    let parsed: string[] = [];
    const c2 = new MetadataCache(v2, {
      store,
      parseMany: async (texts) => {
        parsed = texts;
        const { extractMetadata } = await import("@tessera-notes/markdown");
        return texts.map((t) => extractMetadata(t));
      },
    });
    await c2.initialize();
    await c2.flush();
    expect(parsed).toEqual(["#y"]);
    expect(c2.getCache("b.md")?.tags?.[0]?.tag).toBe("#y");
    expect(c2.resolvedLinks["a.md"]).toEqual({ "b.md": 1 });
    expect([...store.data.keys()].sort()).toEqual(["a.md", "b.md"]);
  });
});
