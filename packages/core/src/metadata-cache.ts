// Per-file metadata and the vault-wide link graph, matching Obsidian's MetadataCache API shape.

import {
  type CachedMetadata,
  extractMetadata,
  getLinkpath,
  type ReferenceCache,
} from "@tessera-notes/markdown";
import { Events } from "./events";
import { dirname, extname, joinPath, normalizePath } from "./path";
import { type TAbstractFile, TFile, type Vault } from "./vault";

/** Metadata as stored between sessions, keyed by path. */
export interface StoredMetadata {
  mtime: number;
  size: number;
  meta: CachedMetadata;
}

/** Where the cache is kept between sessions (IndexedDB in the app). */
export interface MetadataStore {
  load(): Promise<Map<string, StoredMetadata>>;
  /** Save entries; a null value removes that path. */
  save(entries: Map<string, StoredMetadata | null>): Promise<void>;
}

export interface MetadataCacheOptions {
  store?: MetadataStore;
  /** Parse many notes at once, for example in a worker. Defaults to parsing in place. */
  parseMany?: (texts: string[]) => Promise<CachedMetadata[]>;
}

export type LinkCounts = Record<string, Record<string, number>>;

export type NewLinkFormat = "shortest" | "relative" | "absolute";

type CacheEvents = {
  changed: [file: TFile, data: string, cache: CachedMetadata];
  deleted: [file: TFile, prevCache: CachedMetadata | null];
  resolve: [file: TFile];
  resolved: [];
};

/** Resolve "../x" and "./x" against a folder. */
function resolveRelative(folder: string, linkpath: string): string {
  const parts = folder === "/" ? [] : folder.split("/");
  for (const seg of linkpath.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

export class MetadataCache extends Events<CacheEvents> {
  private caches = new Map<string, CachedMetadata>();
  /** Lower-cased path -> file, for case-insensitive lookups. */
  private byLowerPath = new Map<string, TFile>();
  /** Lower-cased file name (with extension) -> files with that name. */
  private byLowerName = new Map<string, TFile[]>();
  resolvedLinks: LinkCounts = {};
  unresolvedLinks: LinkCounts = {};
  private initialized = false;

  private readonly store: MetadataStore | null;
  private readonly parseMany: (texts: string[]) => Promise<CachedMetadata[]>;
  private pendingSaves = new Map<string, StoredMetadata | null>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly vault: Vault,
    opts: MetadataCacheOptions = {},
  ) {
    super();
    this.store = opts.store ?? null;
    this.parseMany = opts.parseMany ?? (async (texts) => texts.map((t) => extractMetadata(t)));
  }

  /**
   * Build metadata for every Markdown file and resolve all links. Files unchanged since the
   * last session (same mtime and size) come from the store without being read.
   */
  async initialize(): Promise<void> {
    this.rebuildIndex();
    const files = this.vault.getMarkdownFiles();
    const stored = this.store ? await this.store.load().catch(() => new Map()) : new Map();
    const stale: TFile[] = [];
    for (const f of files) {
      const s = stored.get(f.path);
      if (s && s.mtime === f.stat.mtime && s.size === f.stat.size) this.caches.set(f.path, s.meta);
      else stale.push(f);
    }
    const BATCH = 200;
    for (let i = 0; i < stale.length; i += BATCH) {
      const batch = stale.slice(i, i + BATCH);
      const texts = await Promise.all(batch.map((f) => this.vault.cachedRead(f)));
      const metas = await this.parseMany(texts);
      batch.forEach((f, j) => {
        this.caches.set(f.path, metas[j]!);
        this.queueSave(f);
      });
    }
    // Forget files that no longer exist.
    for (const path of stored.keys()) if (!this.caches.has(path)) this.queueRemove(path);
    this.resolveAll();
    this.initialized = true;
    this.vault.on("create", (f) => this.onCreate(f));
    this.vault.on("modify", (f) => void this.onModify(f));
    this.vault.on("delete", (f) => this.onDelete(f));
    this.vault.on("rename", (f, old) => this.onRename(f, old));
    this.trigger("resolved");
  }

  getFileCache(file: TFile): CachedMetadata | null {
    return this.caches.get(file.path) ?? null;
  }

  getCache(path: string): CachedMetadata | null {
    return this.caches.get(normalizePath(path)) ?? null;
  }

  /** Parse a file now and update its cache (used after edits that must be visible at once). */
  async reparse(file: TFile, data?: string): Promise<CachedMetadata> {
    const text = data ?? (await this.vault.cachedRead(file));
    const cache = extractMetadata(text);
    this.caches.set(file.path, cache);
    this.queueSave(file);
    this.resolveFile(file.path);
    this.trigger("changed", file, text, cache);
    this.trigger("resolve", file);
    this.trigger("resolved");
    return cache;
  }

  // ----- link resolution -----

  /**
   * Find the file a link points to, the way Obsidian does: exact or relative path first,
   * then by file name anywhere in the vault, preferring the linking file's folder,
   * then the shortest path.
   */
  getFirstLinkpathDest(linkpath: string, sourcePath: string): TFile | null {
    const lp = normalizePath(linkpath.trim());
    if (lp === "/" || lp === "") {
      return this.vault.getFileByPath(sourcePath);
    }
    const sourceFolder = dirname(sourcePath);
    const withMd = (p: string) => (extname(p) ? [p, `${p}.md`] : [`${p}.md`, p]);

    // Explicit relative paths resolve only against the linking file's folder.
    if (linkpath.startsWith("./") || linkpath.startsWith("../")) {
      for (const c of withMd(resolveRelative(sourceFolder, linkpath.trim()))) {
        const f = this.byLowerPath.get(c.toLowerCase());
        if (f) return f;
      }
      return null;
    }
    const candidates = withMd(lp);

    // Path from vault root, then relative to the source folder.
    for (const c of candidates) {
      const f = this.byLowerPath.get(c.toLowerCase());
      if (f) return f;
    }
    for (const c of candidates) {
      const f = this.byLowerPath.get(joinPath(sourceFolder, c).toLowerCase());
      if (f) return f;
    }

    // By name, possibly with a partial folder path ("sub/Note" matches "a/sub/Note.md").
    for (const c of candidates) {
      const name = c.slice(c.lastIndexOf("/") + 1).toLowerCase();
      const suffix = "/" + c.toLowerCase();
      const matches = (this.byLowerName.get(name) ?? []).filter((f) =>
        ("/" + f.path.toLowerCase()).endsWith(suffix),
      );
      if (matches.length === 0) continue;
      if (matches.length === 1) return matches[0]!;
      return [...matches].sort((a, b) => {
        const sa = dirname(a.path) === sourceFolder ? 0 : 1;
        const sb = dirname(b.path) === sourceFolder ? 0 : 1;
        if (sa !== sb) return sa - sb;
        const da = a.path.split("/").length;
        const db = b.path.split("/").length;
        if (da !== db) return da - db;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      })[0]!;
    }
    return null;
  }

  /** Link text to use when linking to `file` from `sourcePath`. */
  fileToLinktext(
    file: TFile,
    sourcePath: string,
    omitMdExtension = true,
    format: NewLinkFormat = "shortest",
  ): string {
    const strip = (p: string) => (omitMdExtension && file.extension === "md" ? p.slice(0, -3) : p);
    if (format === "absolute") return strip(file.path);
    if (format === "relative") {
      const from = dirname(sourcePath) === "/" ? [] : dirname(sourcePath).split("/");
      const to = file.path.split("/");
      let i = 0;
      while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
      const up = from.slice(i).map(() => "..");
      const rel = [...up, ...to.slice(i)].join("/");
      return strip(rel);
    }
    // Shortest: the bare name if it resolves uniquely to this file from anywhere.
    const name = strip(file.name);
    const sameName = this.byLowerName.get(file.name.toLowerCase()) ?? [];
    if (sameName.length <= 1) return name;
    return strip(file.path);
  }

  // ----- index maintenance -----

  private rebuildIndex() {
    this.byLowerPath.clear();
    this.byLowerName.clear();
    for (const f of this.vault.getFiles()) this.indexFile(f);
  }

  private indexFile(f: TFile) {
    this.byLowerPath.set(f.path.toLowerCase(), f);
    const key = f.name.toLowerCase();
    const list = this.byLowerName.get(key) ?? [];
    if (!list.includes(f)) list.push(f);
    this.byLowerName.set(key, list);
  }

  private refsOf(cache: CachedMetadata): ReferenceCache[] {
    const fm = (cache.frontmatterLinks ?? []).map((l) => ({
      ...l,
      position: { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: 0, offset: 0 } },
    }));
    return [...(cache.links ?? []), ...(cache.embeds ?? []), ...fm];
  }

  private resolveFile(path: string) {
    const cache = this.caches.get(path);
    const resolved: Record<string, number> = {};
    const unresolved: Record<string, number> = {};
    if (cache) {
      for (const ref of this.refsOf(cache)) {
        const lp = getLinkpath(ref.link);
        if (lp === "") continue; // same-file heading/block link
        const dest = this.getFirstLinkpathDest(lp, path);
        if (dest) resolved[dest.path] = (resolved[dest.path] ?? 0) + 1;
        else unresolved[lp] = (unresolved[lp] ?? 0) + 1;
      }
    }
    this.resolvedLinks[path] = resolved;
    this.unresolvedLinks[path] = unresolved;
  }

  private resolveAll() {
    this.resolvedLinks = {};
    this.unresolvedLinks = {};
    for (const path of this.caches.keys()) this.resolveFile(path);
  }

  private onCreate(f: TAbstractFile) {
    if (!(f instanceof TFile)) return;
    this.indexFile(f);
    if (f.extension === "md") void this.reparse(f);
    // A new file can resolve links that were unresolved before.
    this.resolveAll();
    this.trigger("resolved");
  }

  private async onModify(f: TFile) {
    if (f.extension !== "md") return;
    await this.reparse(f);
  }

  private onDelete(f: TAbstractFile) {
    const paths =
      f instanceof TFile
        ? [f.path]
        : [...this.caches.keys()].filter((p) => p.startsWith(f.path + "/"));
    for (const path of paths) {
      const prev = this.caches.get(path) ?? null;
      this.caches.delete(path);
      this.queueRemove(path);
      delete this.resolvedLinks[path];
      delete this.unresolvedLinks[path];
      if (f instanceof TFile) this.trigger("deleted", f, prev);
    }
    this.rebuildIndex();
    this.resolveAll();
    this.trigger("resolved");
  }

  private onRename(f: TAbstractFile, oldPath: string) {
    const moved: [string, string][] = [];
    if (f instanceof TFile) moved.push([oldPath, f.path]);
    else {
      for (const p of [...this.caches.keys()]) {
        if (p.startsWith(oldPath + "/")) moved.push([p, f.path + p.slice(oldPath.length)]);
      }
    }
    for (const [from, to] of moved) {
      const c = this.caches.get(from);
      if (c) {
        this.caches.delete(from);
        this.caches.set(to, c);
        this.queueRemove(from);
        const file = this.vault.getFileByPath(to);
        if (file) this.queueSave(file);
      }
    }
    this.rebuildIndex();
    this.resolveAll();
    this.trigger("resolved");
  }

  // ----- persistence -----

  private queueSave(file: TFile) {
    const meta = this.caches.get(file.path);
    if (!this.store || !meta) return;
    this.pendingSaves.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, meta });
    this.scheduleFlush();
  }

  private queueRemove(path: string) {
    if (!this.store) return;
    this.pendingSaves.set(path, null);
    this.scheduleFlush();
  }

  private scheduleFlush() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), 1000);
  }

  /** Write pending cache changes to the store now. */
  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.store || this.pendingSaves.size === 0) return;
    const batch = this.pendingSaves;
    this.pendingSaves = new Map();
    await this.store.save(batch).catch(() => {});
  }

  get isInitialized() {
    return this.initialized;
  }

  /** Files that link to `file`, with link counts. */
  getBacklinkSources(file: TFile): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [src, dests] of Object.entries(this.resolvedLinks)) {
      const n = dests[file.path];
      if (n) out[src] = n;
    }
    return out;
  }
}
