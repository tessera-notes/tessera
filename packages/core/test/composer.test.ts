import { expect, test } from "vitest";
import {
  DEFAULT_FILE_SETTINGS,
  FileManager,
  headingSection,
  MemoryAdapter,
  mergeNotes,
  MetadataCache,
  Vault,
} from "../src/index";
import { extractMetadata } from "@tessera-notes/markdown";

test("merge appends, joins properties, redirects links, removes the source", async () => {
  const adapter = new MemoryAdapter({
    "A.md": "---\ntags: [x]\nstatus: draft\n---\nFrom A\n",
    "B.md": "---\ntags: [y]\n---\nIn B\n",
    "C.md": "See [[A]] and [[A#Part|p]] and [a](A.md)",
  });
  const vault = new Vault(adapter);
  await vault.load();
  const cache = new MetadataCache(vault);
  await cache.initialize();
  const fm = new FileManager(vault, cache, () => ({
    ...DEFAULT_FILE_SETTINGS,
    alwaysUpdateLinks: true,
  }));
  await mergeNotes(vault, fm, vault.getFileByPath("A.md")!, vault.getFileByPath("B.md")!, (f) =>
    vault.delete(f),
  );
  expect(await adapter.read("B.md")).toBe(
    "---\ntags:\n  - y\n  - x\nstatus: draft\n---\nIn B\n\nFrom A\n",
  );
  expect(await adapter.read("C.md")).toBe("See [[B]] and [[B#Part|p]] and [a](B.md)");
  expect(await adapter.exists("A.md")).toBe(false);
});

test("heading section", () => {
  const text = "# A\none\n## B\ntwo\n# C\nthree";
  const headings = extractMetadata(text).headings!;
  const s = headingSection(text, headings, text.indexOf("two"))!;
  expect(text.slice(s.from, s.to)).toBe("## B\ntwo\n");
  expect(headingSection("no headings", [], 3)).toBeNull();
});
