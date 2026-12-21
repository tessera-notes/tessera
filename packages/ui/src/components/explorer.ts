import { type TAbstractFile, TFile, TFolder } from "@tessera-notes/core";

export type SortOrder =
  | "alphabetical"
  | "alphabeticalReverse"
  | "byModifiedTime"
  | "byModifiedTimeReverse"
  | "byCreatedTime"
  | "byCreatedTimeReverse";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Children of a folder in explorer order: folders first (by name), then files by `order`. */
export function sortedChildren(
  folder: TFolder,
  order: SortOrder,
  showUnsupported: boolean,
): TAbstractFile[] {
  const folders = folder.children.filter((c): c is TFolder => c instanceof TFolder);
  const files = folder.children.filter(
    (c): c is TFile => c instanceof TFile && (showUnsupported || isSupported(c)),
  );
  folders.sort((a, b) => collator.compare(a.name, b.name));
  if (order === "alphabeticalReverse") folders.reverse();
  const by: Record<SortOrder, (a: TFile, b: TFile) => number> = {
    alphabetical: (a, b) => collator.compare(a.basename, b.basename),
    alphabeticalReverse: (a, b) => collator.compare(b.basename, a.basename),
    byModifiedTime: (a, b) => b.stat.mtime - a.stat.mtime,
    byModifiedTimeReverse: (a, b) => a.stat.mtime - b.stat.mtime,
    byCreatedTime: (a, b) => b.stat.ctime - a.stat.ctime,
    byCreatedTimeReverse: (a, b) => a.stat.ctime - b.stat.ctime,
  };
  files.sort(by[order]);
  return [...folders, ...files];
}

const SUPPORTED =
  /^(md|canvas|base|png|jpe?g|gif|bmp|svg|webp|avif|mp3|wav|m4a|ogg|flac|3gp|webm|mp4|mov|mkv|ogv|pdf)$/;

export function isSupported(f: TFile) {
  return SUPPORTED.test(f.extension);
}
