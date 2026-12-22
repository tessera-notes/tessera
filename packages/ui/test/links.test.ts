import { MemoryAdapter, MetadataCache, Vault } from "@tessera-notes/core";
import { expect, test } from "vitest";
import { linkedMentions, linkMention, unlinkedMentions } from "../src/links";

async function open(files: Record<string, string>) {
  const adapter = new MemoryAdapter(files);
  const vault = new Vault(adapter);
  await vault.load();
  const cache = new MetadataCache(vault);
  await cache.initialize();
  return { vault, cache, adapter };
}

test("linked mentions list each linking line", async () => {
  const { vault, cache } = await open({
    "Target.md": "",
    "a.md": "first [[Target]]\nsecond ![[Target]]\n",
    "b.md": '---\nup: "[[Target]]"\n---\nnone',
    "c.md": "[[Other]]",
  });
  const groups = await linkedMentions(vault, cache, vault.getFileByPath("Target.md")!);
  expect(groups.map((g) => [g.source.path, g.mentions.map((m) => m.lineText)])).toEqual([
    ["a.md", ["first [[Target]]", "second ![[Target]]"]],
    ["b.md", ["(in properties)"]],
  ]);
});

test("unlinked mentions skip links, code, tags, urls and partial words", async () => {
  const { vault, cache } = await open({
    "Tessera.md": "---\naliases: [Mosaic]\n---\n",
    "a.md": [
      "I like Tessera a lot.",
      "Already [[Tessera]] linked.",
      "In `Tessera` code.",
      "Tesseract is different.",
      "Lowercase tessera counts.",
      "See https://x.org/Tessera here.",
      "A mosaic too.",
      "```",
      "Tessera in a block",
      "```",
    ].join("\n"),
  });
  const groups = await unlinkedMentions(vault, cache, vault.getFileByPath("Tessera.md")!);
  expect(groups[0]!.mentions.map((m) => m.lineText)).toEqual([
    "I like Tessera a lot.",
    "Lowercase tessera counts.",
    "A mosaic too.",
  ]);
});

test("linking a mention keeps the shown text", async () => {
  const { vault, cache, adapter } = await open({ "Tessera.md": "", "a.md": "tessera and Tessera" });
  const target = vault.getFileByPath("Tessera.md")!;
  const source = vault.getFileByPath("a.md")!;
  const [group] = await unlinkedMentions(vault, cache, target);
  await linkMention(vault, cache, target, source, group!.mentions[1]!);
  expect(await adapter.read("a.md")).toBe("tessera and [[Tessera]]");
  const [again] = await unlinkedMentions(vault, cache, target);
  await linkMention(vault, cache, target, source, again!.mentions[0]!);
  expect(await adapter.read("a.md")).toBe("[[Tessera|tessera]] and [[Tessera]]");
});
