// File operations that need knowledge of links and settings: rename with link updates,
// link generation, and where new notes and attachments go.

import { getLinkpath, parseLinktext, type ReferenceCache } from "@tessera-notes/markdown";
import type { MetadataCache, NewLinkFormat } from "./metadata-cache";
import { basename, dirname, extname, joinPath, normalizePath, stripExtension } from "./path";
import { type TAbstractFile, TFile, TFolder, type Vault } from "./vault";

/** The subset of Obsidian's app.json that file operations depend on. */
export interface FileSettings {
  alwaysUpdateLinks: boolean;
  newLinkFormat: NewLinkFormat;
  useMarkdownLinks: boolean;
  /** "root", "current" (same folder as the active note) or "folder". */
  newFileLocation: "root" | "current" | "folder";
  newFileFolderPath: string;
  /** "/" (vault root), "./" (same folder as note), "./sub" (subfolder of note's folder) or a folder path. */
  attachmentFolderPath: string;
}

export const DEFAULT_FILE_SETTINGS: FileSettings = {
  alwaysUpdateLinks: false,
  newLinkFormat: "shortest",
  useMarkdownLinks: false,
  newFileLocation: "root",
  newFileFolderPath: "",
  attachmentFolderPath: "/",
};

interface PendingRef {
  ref: ReferenceCache | FrontmatterRef;
  dest: TFile;
}

interface FrontmatterRef {
  frontmatter: true;
  link: string;
  original: string;
}

const isFm = (r: ReferenceCache | FrontmatterRef): r is FrontmatterRef => "frontmatter" in r;

/** Encode a vault path for use in a Markdown link destination. */
export function encodeMarkdownLinkPath(path: string): string {
  return path.replace(/[ %()<>[\]]/g, (c) => encodeURIComponent(c));
}

export class FileManager {
  constructor(
    readonly vault: Vault,
    readonly metadataCache: MetadataCache,
    private readonly settings: () => FileSettings,
    /** Asked when "always update links" is off. Return true to update. */
    private readonly confirmUpdateLinks: (count: number) => Promise<boolean> = async () => true,
  ) {}

  /**
   * Rename or move a file or folder. Links pointing at it (and relative links inside it)
   * are rewritten when they would otherwise break or name the old file.
   */
  async renameFile(file: TAbstractFile, newPath: string): Promise<void> {
    const pending = this.collectAffectedLinks(file);
    await this.vault.rename(file, newPath);
    if (pending.size === 0) return;

    let count = 0;
    for (const refs of pending.values()) count += refs.length;
    if (!this.settings().alwaysUpdateLinks && !(await this.confirmUpdateLinks(count))) return;

    for (const [source, refs] of pending) {
      await this.vault.process(source, (text) => this.rewrite(text, source, refs));
    }
  }

  private collectAffectedLinks(file: TAbstractFile): Map<TFile, PendingRef[]> {
    const moved = new Set<TFile>();
    if (file instanceof TFile) moved.add(file);
    else if (file instanceof TFolder) {
      const walk = (f: TAbstractFile) => {
        if (f instanceof TFile) moved.add(f);
        else if (f instanceof TFolder) f.children.forEach(walk);
      };
      walk(file);
    }

    const out = new Map<TFile, PendingRef[]>();
    for (const source of this.vault.getMarkdownFiles()) {
      const cache = this.metadataCache.getFileCache(source);
      if (!cache) continue;
      const refs: (ReferenceCache | FrontmatterRef)[] = [
        ...(cache.links ?? []),
        ...(cache.embeds ?? []),
        ...(cache.frontmatterLinks ?? []).map((l): FrontmatterRef => ({
          frontmatter: true,
          link: l.link,
          original: l.original,
        })),
      ];
      const pending: PendingRef[] = [];
      for (const ref of refs) {
        const lp = getLinkpath(ref.link);
        if (lp === "") continue;
        const dest = this.metadataCache.getFirstLinkpathDest(lp, source.path);
        if (dest && (moved.has(dest) || moved.has(source))) pending.push({ ref, dest });
      }
      if (pending.length) out.set(source, pending);
    }
    return out;
  }

  private rewrite(text: string, source: TFile, refs: PendingRef[]): string {
    // Body links, replaced from the end so earlier offsets stay valid.
    const body = refs
      .filter((p): p is PendingRef & { ref: ReferenceCache } => !isFm(p.ref))
      .sort((a, b) => b.ref.position.start.offset - a.ref.position.start.offset);
    for (const { ref, dest } of body) {
      const { start, end } = ref.position;
      if (text.slice(start.offset, end.offset) !== ref.original) continue; // changed meanwhile
      const replacement = this.relink(ref.original, ref.link, source, dest);
      if (replacement !== null) {
        text = text.slice(0, start.offset) + replacement + text.slice(end.offset);
      }
    }

    // Frontmatter links: minimal text edits inside the YAML block only.
    const fm = refs.filter((p) => isFm(p.ref));
    if (fm.length) {
      const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/.exec(text);
      if (m) {
        let yaml = m[0];
        for (const { ref, dest } of fm) {
          const replacement = this.relink(ref.original, ref.link, source, dest);
          if (replacement !== null) yaml = yaml.split(ref.original).join(replacement);
        }
        text = yaml + text.slice(m[0].length);
      }
    }
    return text;
  }

  /** New source text for one link, or null if it still resolves correctly. */
  private relink(original: string, link: string, source: TFile, dest: TFile): string | null {
    const { path, subpath } = parseLinktext(link);
    if (this.metadataCache.getFirstLinkpathDest(path, source.path) === dest) return null;

    const settings = this.settings();
    if (original.startsWith("[[") || original.startsWith("![[")) {
      const embed = original.startsWith("!");
      const keepMd = /\.md$/i.test(path);
      const target = this.metadataCache.fileToLinktext(
        dest,
        source.path,
        !keepMd,
        settings.newLinkFormat,
      );
      const inner = original.slice(embed ? 3 : 2, -2);
      const pipe = inner.search(/\\?\|/);
      const tail = pipe >= 0 ? inner.slice(pipe) : "";
      return `${embed ? "!" : ""}[[${target}${subpath}${tail}]]`;
    }

    // Markdown link or image: [label](dest "title")
    const m = /^(!?\[[\s\S]*?\]\()(<?)([^)>\s]*|[^>]*)(>?)((?:\s+"[^"]*")?\))$/.exec(original);
    if (!m) return null;
    const target = this.metadataCache.fileToLinktext(
      dest,
      source.path,
      false,
      settings.newLinkFormat,
    );
    const angle = m[2] === "<";
    const url = angle
      ? target + subpath
      : encodeMarkdownLinkPath(target) + subpath.replace(/ /g, "%20");
    return `${m[1]}${m[2]}${url}${m[4]}${m[5]}`;
  }

  /**
   * Point every link to `from` at `to` instead (used when merging notes). Subpaths, aliases
   * and link style are kept.
   */
  async redirectLinks(from: TFile, to: TFile): Promise<number> {
    let count = 0;
    for (const source of this.vault.getMarkdownFiles()) {
      if (source === from) continue;
      const cache = this.metadataCache.getFileCache(source);
      if (!cache) continue;
      const refs = [...(cache.links ?? []), ...(cache.embeds ?? [])].filter((r) => {
        const lp = getLinkpath(r.link);
        return lp !== "" && this.metadataCache.getFirstLinkpathDest(lp, source.path) === from;
      });
      if (!refs.length) continue;
      await this.vault.process(source, (text) => {
        for (const ref of [...refs].sort(
          (a, b) => b.position.start.offset - a.position.start.offset,
        )) {
          const { start, end } = ref.position;
          if (text.slice(start.offset, end.offset) !== ref.original) continue;
          const { subpath } = parseLinktext(ref.link);
          let replacement: string;
          if (ref.original.startsWith("[[") || ref.original.startsWith("![[")) {
            const embed = ref.original.startsWith("!");
            const inner = ref.original.slice(embed ? 3 : 2, -2);
            const pipe = inner.search(/\\?\|/);
            const tail = pipe >= 0 ? inner.slice(pipe) : "";
            const target = this.metadataCache.fileToLinktext(
              to,
              source.path,
              true,
              this.settings().newLinkFormat,
            );
            replacement = `${embed ? "!" : ""}[[${target}${subpath}${tail}]]`;
          } else {
            const m = /^(!?\[[\s\S]*?\]\()(<?)[^)>]*?(>?)((?:\s+"[^"]*")?\))$/.exec(ref.original);
            if (!m) continue;
            const target = this.metadataCache.fileToLinktext(
              to,
              source.path,
              false,
              this.settings().newLinkFormat,
            );
            const url =
              m[2] === "<"
                ? target + subpath
                : encodeMarkdownLinkPath(target) + subpath.replace(/ /g, "%20");
            replacement = `${m[1]}${m[2]}${url}${m[3]}${m[4]}`;
          }
          text = text.slice(0, start.offset) + replacement + text.slice(end.offset);
          count++;
        }
        return text;
      });
    }
    return count;
  }

  /** Link text for inserting a link to `file` into `sourcePath`, honouring settings. */
  generateMarkdownLink(file: TFile, sourcePath: string, subpath = "", alias = ""): string {
    const s = this.settings();
    const embed =
      file.extension !== "md" &&
      /^(png|jpe?g|gif|bmp|svg|webp|avif|mp3|wav|m4a|ogg|flac|webm|mp4|mov|mkv|pdf)$/.test(
        file.extension,
      );
    if (s.useMarkdownLinks) {
      const target = this.metadataCache.fileToLinktext(file, sourcePath, false, s.newLinkFormat);
      const label = alias || (file.extension === "md" ? file.basename : file.name);
      return `${embed ? "!" : ""}[${label}](${encodeMarkdownLinkPath(target)}${subpath.replace(/ /g, "%20")})`;
    }
    const target = this.metadataCache.fileToLinktext(file, sourcePath, true, s.newLinkFormat);
    return `${embed ? "!" : ""}[[${target}${subpath}${alias ? "|" + alias : ""}]]`;
  }

  /** Folder where a new note should be created, given the currently open note. */
  getNewFileParent(sourcePath: string): TFolder {
    const s = this.settings();
    if (s.newFileLocation === "current" && sourcePath) {
      const folder = this.vault.getFolderByPath(dirname(sourcePath));
      if (folder) return folder;
    }
    if (s.newFileLocation === "folder" && s.newFileFolderPath) {
      const folder = this.vault.getFolderByPath(s.newFileFolderPath);
      if (folder) return folder;
    }
    return this.vault.root;
  }

  /** A free path for a new file, adding " 1", " 2"... when the name is taken. */
  getAvailablePath(folderPath: string, name: string, extension: string): string {
    const folder = folderPath === "/" ? "" : normalizePath(folderPath);
    const make = (n: number) =>
      joinPath(folder || "/", `${name}${n ? ` ${n}` : ""}${extension ? `.${extension}` : ""}`);
    const taken = (p: string) =>
      this.vault.getAllLoadedFiles().some((f) => f.path.toLowerCase() === p.toLowerCase());
    let i = 0;
    while (taken(make(i))) i++;
    return make(i);
  }

  /** Where to save a pasted or dropped attachment for the note at `sourcePath`. */
  getAvailablePathForAttachment(filename: string, sourcePath: string): string {
    const setting = this.settings().attachmentFolderPath.trim() || "/";
    const noteFolder = dirname(sourcePath);
    let folder: string;
    if (setting === "/") folder = "/";
    else if (setting === "./" || setting === ".") folder = noteFolder;
    else if (setting.startsWith("./")) folder = joinPath(noteFolder, setting.slice(2));
    else folder = normalizePath(setting);
    const ext = extname(filename);
    return this.getAvailablePath(folder, stripExtension(basename(filename)), ext);
  }
}
