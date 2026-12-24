// The vault: an in-memory tree of the files on disk. Disk is always the source of truth.

import type { AdapterChange, DataAdapter, Stat } from "./adapter";
import { Events } from "./events";
import {
  basename,
  dirname,
  extname,
  isHiddenPath,
  joinPath,
  normalizePath,
  stripExtension,
} from "./path";

export interface FileStats {
  ctime: number;
  mtime: number;
  size: number;
}

export abstract class TAbstractFile {
  name: string;
  parent: TFolder | null = null;

  constructor(
    readonly vault: Vault,
    public path: string,
  ) {
    this.name = path === "/" ? "" : basename(path);
  }

  /** Update path after a rename. Object identity stays the same across renames. */
  setPath(path: string) {
    this.path = path;
    this.name = basename(path);
  }
}

export class TFile extends TAbstractFile {
  stat: FileStats = { ctime: 0, mtime: 0, size: 0 };

  get basename() {
    return stripExtension(this.name);
  }

  get extension() {
    return extname(this.name).toLowerCase();
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  isRoot() {
    return this.path === "/";
  }
}

export interface ModifyInfo {
  /** True when the change came from outside the app (another program or device). */
  external: boolean;
  /** True when sync wrote the change (it is also external to the editor). */
  fromSync?: boolean;
}

type VaultEvents = {
  create: [file: TAbstractFile];
  modify: [file: TFile, info: ModifyInfo];
  delete: [file: TAbstractFile];
  rename: [file: TAbstractFile, oldPath: string];
};

function hash(s: string): string {
  // FNV-1a, enough to recognise our own writes.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${s.length}:${(h >>> 0).toString(16)}`;
}

export class Vault extends Events<VaultEvents> {
  readonly root: TFolder;
  private files = new Map<string, TAbstractFile>();
  private contentCache = new Map<string, { mtime: number; data: string }>();
  private ownWrites = new Map<string, string>();
  private unwatch: (() => void) | null = null;

  constructor(
    readonly adapter: DataAdapter,
    readonly configDir = ".obsidian",
  ) {
    super();
    this.root = new TFolder(this, "/");
    this.files.set("/", this.root);
  }

  getName() {
    return this.adapter.getName();
  }

  /** Scan the whole vault and start watching for external changes. */
  async load(): Promise<void> {
    await this.scanFolder(this.root);
    if (this.adapter.watch) {
      this.unwatch = this.adapter.watch((c) => void this.onExternalChange(c));
    }
  }

  close() {
    this.unwatch?.();
    this.unwatch = null;
  }

  private async scanFolder(folder: TFolder): Promise<void> {
    const listed = await this.adapter.list(folder.path);
    for (const p of listed.folders) {
      if (isHiddenPath(p)) continue;
      const child = new TFolder(this, p);
      this.attach(child, folder);
      await this.scanFolder(child);
    }
    await Promise.all(
      listed.files
        .filter((p) => !isHiddenPath(p))
        .map(async (p) => {
          const f = new TFile(this, p);
          const st = await this.adapter.stat(p);
          if (st) f.stat = toStats(st);
          this.attach(f, folder);
        }),
    );
  }

  private attach(file: TAbstractFile, parent: TFolder) {
    file.parent = parent;
    parent.children.push(file);
    this.files.set(file.path, file);
  }

  private detach(file: TAbstractFile) {
    if (file.parent) file.parent.children = file.parent.children.filter((c) => c !== file);
    file.parent = null;
    const remove = (f: TAbstractFile) => {
      this.files.delete(f.path);
      this.contentCache.delete(f.path);
      if (f instanceof TFolder) f.children.forEach(remove);
    };
    remove(file);
  }

  // ----- lookups -----

  getAbstractFileByPath(path: string): TAbstractFile | null {
    return this.files.get(normalizePath(path)) ?? null;
  }

  getFileByPath(path: string): TFile | null {
    const f = this.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  getFolderByPath(path: string): TFolder | null {
    const f = this.getAbstractFileByPath(path);
    return f instanceof TFolder ? f : null;
  }

  getAllLoadedFiles(): TAbstractFile[] {
    return [...this.files.values()];
  }

  getFiles(): TFile[] {
    return [...this.files.values()].filter((f): f is TFile => f instanceof TFile);
  }

  getMarkdownFiles(): TFile[] {
    return this.getFiles().filter((f) => f.extension === "md");
  }

  // ----- reading -----

  async read(file: TFile): Promise<string> {
    const data = await this.adapter.read(file.path);
    this.contentCache.set(file.path, { mtime: file.stat.mtime, data });
    return data;
  }

  /** Read, using a cached copy when the file has not changed since it was last read. */
  async cachedRead(file: TFile): Promise<string> {
    const c = this.contentCache.get(file.path);
    if (c && c.mtime === file.stat.mtime) return c.data;
    return this.read(file);
  }

  readBinary(file: TFile): Promise<ArrayBuffer> {
    return this.adapter.readBinary(file.path);
  }

  // ----- writing -----

  private async ensureFolder(path: string): Promise<TFolder> {
    const existing = this.getFolderByPath(path);
    if (existing) return existing;
    if (this.getAbstractFileByPath(path)) throw new Error(`Not a folder: ${path}`);
    const parent = await this.ensureFolder(dirname(path));
    await this.adapter.mkdir(path);
    const folder = new TFolder(this, path);
    this.attach(folder, parent);
    this.trigger("create", folder);
    return folder;
  }

  async createFolder(path: string): Promise<TFolder> {
    const p = normalizePath(path);
    if (this.getAbstractFileByPath(p)) throw new Error(`Folder already exists: ${p}`);
    return this.ensureFolder(p);
  }

  async create(path: string, data: string): Promise<TFile> {
    const p = normalizePath(path);
    if (await this.existsCaseInsensitive(p)) throw new Error(`File already exists: ${p}`);
    const parent = await this.ensureFolder(dirname(p));
    this.ownWrites.set(p, hash(data));
    await this.adapter.write(p, data);
    const file = new TFile(this, p);
    await this.refreshStat(file, data);
    this.attach(file, parent);
    this.trigger("create", file);
    return file;
  }

  async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
    const p = normalizePath(path);
    if (await this.existsCaseInsensitive(p)) throw new Error(`File already exists: ${p}`);
    const parent = await this.ensureFolder(dirname(p));
    await this.adapter.writeBinary(p, data);
    const file = new TFile(this, p);
    const st = await this.adapter.stat(p);
    if (st) file.stat = toStats(st);
    this.attach(file, parent);
    this.trigger("create", file);
    return file;
  }

  async modify(file: TFile, data: string): Promise<void> {
    this.ownWrites.set(file.path, hash(data));
    await this.adapter.write(file.path, data);
    await this.refreshStat(file, data);
    this.trigger("modify", file, { external: false });
  }

  /** Overwrite a file's bytes as an edit made here. Reported as `external`,
   * since no editor holds these bytes, so open ones reload them. */
  async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
    this.ownWrites.delete(file.path);
    await this.adapter.writeBinary(file.path, data);
    await this.refreshStat(file);
    this.contentCache.delete(file.path);
    this.trigger("modify", file, { external: true });
  }

  /**
   * Write a file received from sync: atomic, creates missing parent folders,
   * and reported as an external change marked `fromSync` so open editors
   * reload it while sync does not upload it again.
   */
  async writeFromSync(path: string, data: string | ArrayBuffer): Promise<TFile> {
    const p = normalizePath(path);
    const existing = this.getAbstractFileByPath(p);
    if (existing && !(existing instanceof TFile)) throw new Error(`Not a file: ${p}`);
    const parent = await this.ensureFolder(dirname(p));
    if (typeof data === "string") {
      this.ownWrites.set(p, hash(data));
      await this.adapter.write(p, data);
    } else {
      this.ownWrites.delete(p);
      await this.adapter.writeBinary(p, data);
    }
    if (existing) {
      await this.refreshStat(existing, typeof data === "string" ? data : undefined);
      if (typeof data !== "string") this.contentCache.delete(p);
      this.trigger("modify", existing, { external: true, fromSync: true });
      return existing;
    }
    const file = new TFile(this, p);
    await this.refreshStat(file, typeof data === "string" ? data : undefined);
    this.attach(file, parent);
    this.trigger("create", file);
    return file;
  }

  /** Atomically read, transform and write a file. */
  async process(file: TFile, fn: (data: string) => string): Promise<string> {
    const data = await this.read(file);
    const next = fn(data);
    if (next !== data) await this.modify(file, next);
    return next;
  }

  async append(file: TFile, data: string): Promise<void> {
    await this.process(file, (d) => d + data);
  }

  /** Move or rename on disk. Link updates are FileManager's job. */
  async rename(file: TAbstractFile, newPath: string): Promise<void> {
    const to = normalizePath(newPath);
    const from = file.path;
    if (to === from) return;
    const clash = this.getAbstractFileByPath(to);
    if (clash && clash !== file) throw new Error(`Destination already exists: ${to}`);
    if (file instanceof TFolder && (to + "/").startsWith(from + "/")) {
      throw new Error("Cannot move a folder into itself");
    }
    const parent = await this.ensureFolder(dirname(to));
    await this.adapter.rename(from, to);

    this.detachKeepIdentity(file);
    const repath = (f: TAbstractFile, p: string) => {
      const old = f.path;
      f.setPath(p);
      this.files.set(p, f);
      const cached = this.contentCache.get(old);
      if (cached) {
        this.contentCache.delete(old);
        this.contentCache.set(p, cached);
      }
      if (f instanceof TFolder) {
        for (const c of f.children) repath(c, joinPath(p, c.name));
      }
    };
    repath(file, to);
    file.parent = parent;
    parent.children.push(file);
    this.trigger("rename", file, from);
  }

  private detachKeepIdentity(file: TAbstractFile) {
    if (file.parent) file.parent.children = file.parent.children.filter((c) => c !== file);
    const drop = (f: TAbstractFile) => {
      this.files.delete(f.path);
      if (f instanceof TFolder) f.children.forEach(drop);
    };
    drop(file);
  }

  async delete(file: TAbstractFile): Promise<void> {
    if (file instanceof TFolder) await this.adapter.rmdir(file.path, true);
    else await this.adapter.remove(file.path);
    this.detach(file);
    this.trigger("delete", file);
  }

  /** Move to the OS trash if possible, otherwise to the vault's ".trash" folder. */
  async trash(file: TAbstractFile, system: boolean): Promise<void> {
    if (system && (await this.adapter.trashSystem(file.path))) {
      this.detach(file);
      this.trigger("delete", file);
      return;
    }
    await this.trashLocal(file);
  }

  private async trashLocal(file: TAbstractFile) {
    if (!(await this.adapter.exists(".trash"))) await this.adapter.mkdir(".trash");
    let target = `.trash/${file.name}`;
    for (let i = 1; await this.adapter.exists(target); i++) {
      const ext = file instanceof TFile ? extname(file.name) : "";
      const stem = ext ? stripExtension(file.name) : file.name;
      target = `.trash/${stem} ${i}${ext ? "." + ext : ""}`;
    }
    await this.adapter.rename(file.path, target);
    this.detach(file);
    this.trigger("delete", file);
  }

  private async existsCaseInsensitive(path: string): Promise<boolean> {
    if (await this.adapter.exists(path)) return true;
    const lower = path.toLowerCase();
    return [...this.files.keys()].some((p) => p.toLowerCase() === lower);
  }

  private async refreshStat(file: TFile, data?: string) {
    const st = await this.adapter.stat(file.path);
    if (st) file.stat = toStats(st);
    if (data !== undefined) this.contentCache.set(file.path, { mtime: file.stat.mtime, data });
  }

  // ----- external changes -----

  /**
   * Compare the tree with what is on disk and apply the differences as external changes.
   * Used where the platform cannot watch files (Android) and after resuming.
   */
  async rescan(): Promise<void> {
    const onDisk = new Map<string, "file" | "folder">();
    const walk = async (dir: string) => {
      const l = await this.adapter.list(dir);
      for (const f of l.folders) {
        if (isHiddenPath(f)) continue;
        onDisk.set(f, "folder");
        await walk(f);
      }
      for (const f of l.files) if (!isHiddenPath(f)) onDisk.set(f, "file");
    };
    await walk("/");

    for (const f of this.getAllLoadedFiles()) {
      if (f.path === "/" || onDisk.has(f.path)) continue;
      if (!this.getAbstractFileByPath(f.path)) continue; // removed with its parent already
      await this.onExternalChange({
        type: "deleted",
        kind: f instanceof TFolder ? "folder" : "file",
        path: f.path,
      });
    }
    for (const [path, kind] of onDisk) {
      const existing = this.getAbstractFileByPath(path);
      if (!existing) {
        await this.onExternalChange({ type: "created", kind, path });
      } else if (existing instanceof TFile) {
        const st = await this.adapter.stat(path);
        if (st && (st.mtime !== existing.stat.mtime || st.size !== existing.stat.size)) {
          await this.onExternalChange({ type: "modified", kind: "file", path });
        }
      }
    }
  }

  private async onExternalChange(c: AdapterChange): Promise<void> {
    const path = normalizePath(c.path);
    if (isHiddenPath(path)) return;
    const existing = this.getAbstractFileByPath(path);

    if (c.type === "deleted") {
      if (existing) {
        this.detach(existing);
        this.trigger("delete", existing);
      }
      return;
    }

    if (c.kind === "folder") {
      if (!existing && (await this.adapter.exists(path))) await this.ensureFolder(path);
      return;
    }

    if (!(await this.adapter.exists(path))) return;
    if (existing instanceof TFile) {
      const data = await this.adapter.read(path).catch(() => null);
      if (data === null) return;
      if (this.ownWrites.get(path) === hash(data)) {
        await this.refreshStat(existing, data);
        return;
      }
      this.ownWrites.delete(path);
      await this.refreshStat(existing, data);
      this.trigger("modify", existing, { external: true });
      return;
    }
    if (!existing) {
      const parent = await this.ensureFolder(dirname(path));
      const file = new TFile(this, path);
      await this.refreshStat(file);
      this.attach(file, parent);
      this.trigger("create", file);
    }
  }
}

function toStats(st: Stat): FileStats {
  return { ctime: st.ctime, mtime: st.mtime, size: st.size };
}
