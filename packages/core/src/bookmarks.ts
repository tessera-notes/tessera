// Bookmarks in Obsidian's bookmarks.json format.

/** One entry: "file" (optionally with a #heading or #^block subpath), "folder", "search", "url",
 * "group" (with items), or a type Tessera does not know yet (kept as it is). */
export interface BookmarkItem {
  type: string;
  ctime: number;
  title?: string;
  path?: string;
  subpath?: string;
  query?: string;
  url?: string;
  items?: BookmarkItem[];
  [key: string]: unknown;
}

export interface BookmarksData {
  items: BookmarkItem[];
}

/** Read bookmarks.json content, keeping unknown item types untouched. */
export function parseBookmarks(raw: unknown): BookmarksData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { items: [] };
  const items = (raw as { items?: unknown }).items;
  return {
    items: Array.isArray(items)
      ? (items.filter((i) => i && typeof i === "object") as BookmarkItem[])
      : [],
  };
}

function walk(items: BookmarkItem[], fn: (item: BookmarkItem) => void) {
  for (const it of items) {
    fn(it);
    if (it.type === "group" && Array.isArray(it.items)) walk(it.items, fn);
  }
}

export function isBookmarked(data: BookmarksData, path: string, subpath = ""): boolean {
  let found = false;
  walk(data.items, (it) => {
    if (
      (it.type === "file" || it.type === "folder") &&
      it.path === path &&
      (it.subpath ?? "") === subpath
    ) {
      found = true;
    }
  });
  return found;
}

/** Remove matching items anywhere in the tree. */
export function removeBookmarks(
  data: BookmarksData,
  match: (it: BookmarkItem) => boolean,
): BookmarksData {
  const strip = (items: BookmarkItem[]): BookmarkItem[] =>
    items
      .filter((it) => !match(it))
      .map((it) => (it.type === "group" ? { ...it, items: strip(it.items ?? []) } : it));
  return { ...data, items: strip(data.items) };
}

/** Follow a rename or move of a file or folder (folders move everything under them). */
export function renameInBookmarks(
  data: BookmarksData,
  oldPath: string,
  newPath: string,
): { data: BookmarksData; changed: boolean } {
  let changed = false;
  const fix = (items: BookmarkItem[]): BookmarkItem[] =>
    items.map((it) => {
      if (it.type === "group") return { ...it, items: fix(it.items ?? []) };
      if ((it.type === "file" || it.type === "folder") && typeof it.path === "string") {
        if (it.path === oldPath) {
          changed = true;
          return { ...it, path: newPath };
        }
        if (it.path.startsWith(oldPath + "/")) {
          changed = true;
          return { ...it, path: newPath + it.path.slice(oldPath.length) };
        }
      }
      return it;
    });
  return { data: { ...data, items: fix(data.items) }, changed };
}
