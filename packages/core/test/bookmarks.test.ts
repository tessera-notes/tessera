import { expect, test } from "vitest";
import { isBookmarked, parseBookmarks, removeBookmarks, renameInBookmarks } from "../src/bookmarks";

const raw = {
  items: [
    { type: "file", ctime: 1, path: "a.md" },
    {
      type: "group",
      ctime: 2,
      title: "G",
      items: [
        { type: "file", ctime: 3, path: "f/b.md", subpath: "#H" },
        { type: "folder", ctime: 4, path: "f" },
      ],
    },
    { type: "graph", ctime: 5, title: "Graph", options: { x: 1 } },
  ],
};

test("parse keeps unknown types; lookup with subpath", () => {
  const d = parseBookmarks(raw);
  expect(d.items).toHaveLength(3);
  expect(isBookmarked(d, "a.md")).toBe(true);
  expect(isBookmarked(d, "f/b.md")).toBe(false);
  expect(isBookmarked(d, "f/b.md", "#H")).toBe(true);
  expect(parseBookmarks("junk")).toEqual({ items: [] });
});

test("renaming a folder moves bookmarks under it", () => {
  const { data, changed } = renameInBookmarks(parseBookmarks(raw), "f", "g");
  expect(changed).toBe(true);
  expect(isBookmarked(data, "g/b.md", "#H")).toBe(true);
  expect(isBookmarked(data, "g")).toBe(true);
  expect(renameInBookmarks(parseBookmarks(raw), "zzz", "y").changed).toBe(false);
});

test("remove works inside groups", () => {
  const d = removeBookmarks(
    parseBookmarks(raw),
    (it) => it.type === "file" && it.path === "f/b.md",
  );
  expect(JSON.stringify(d)).not.toContain("f/b.md");
  expect(JSON.stringify(d)).toContain('"type":"graph"');
});
