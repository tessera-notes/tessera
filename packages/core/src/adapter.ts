// Storage backends. Desktop uses Node fs, Android uses Capacitor, tests use MemoryAdapter.
// All paths are vault-relative (see path.ts).

export interface Stat {
  type: "file" | "folder";
  ctime: number;
  mtime: number;
  size: number;
}

export interface ListedFiles {
  /** Direct child files, as vault-relative paths. */
  files: string[];
  /** Direct child folders, as vault-relative paths. */
  folders: string[];
}

export interface AdapterChange {
  type: "created" | "modified" | "deleted";
  kind: "file" | "folder";
  path: string;
}

export interface DataAdapter {
  getName(): string;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<Stat | null>;
  list(path: string): Promise<ListedFiles>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Must be atomic: readers see the old or the new content, never a mix. Parent must exist. */
  write(path: string, data: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Move to the OS trash. Returns false if not supported. */
  trashSystem(path: string): Promise<boolean>;
  /** Watch for changes made outside the app. Returns an unsubscribe function. */
  watch?(onChange: (change: AdapterChange) => void): () => void;
}

interface MemEntry {
  type: "file" | "folder";
  data?: string | ArrayBuffer;
  ctime: number;
  mtime: number;
}

/** In-memory adapter for tests. Use `externalWrite` etc. to simulate other programs. */
export class MemoryAdapter implements DataAdapter {
  private entries = new Map<string, MemEntry>([["/", { type: "folder", ctime: 0, mtime: 0 }]]);
  private listeners = new Set<(c: AdapterChange) => void>();
  private clock = 1;

  constructor(files: Record<string, string> = {}) {
    for (const [p, data] of Object.entries(files)) this.seed(p, data);
  }

  private now() {
    return this.clock++;
  }

  private parentOf(p: string) {
    const i = p.lastIndexOf("/");
    return i < 0 ? "/" : p.slice(0, i);
  }

  private seed(path: string, data: string | ArrayBuffer) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!this.entries.has(dir)) this.entries.set(dir, { type: "folder", ctime: 0, mtime: 0 });
    }
    const t = this.now();
    this.entries.set(path, { type: "file", data, ctime: t, mtime: t });
  }

  getName() {
    return "memory";
  }

  async exists(path: string) {
    return this.entries.has(path);
  }

  async stat(path: string): Promise<Stat | null> {
    const e = this.entries.get(path);
    if (!e) return null;
    const size =
      e.data === undefined
        ? 0
        : typeof e.data === "string"
          ? new TextEncoder().encode(e.data).length
          : e.data.byteLength;
    return { type: e.type, ctime: e.ctime, mtime: e.mtime, size };
  }

  async list(path: string): Promise<ListedFiles> {
    const files: string[] = [];
    const folders: string[] = [];
    for (const [p, e] of this.entries) {
      if (p === "/" || this.parentOf(p) !== path) continue;
      (e.type === "file" ? files : folders).push(p);
    }
    return { files, folders };
  }

  private file(path: string): MemEntry {
    const e = this.entries.get(path);
    if (!e || e.type !== "file") throw new Error(`ENOENT: ${path}`);
    return e;
  }

  async read(path: string) {
    const d = this.file(path).data;
    return typeof d === "string" ? d : new TextDecoder().decode(d);
  }

  async readBinary(path: string) {
    const d = this.file(path).data;
    return typeof d === "string" ? (new TextEncoder().encode(d).buffer as ArrayBuffer) : d!;
  }

  private assertParent(path: string) {
    const parent = this.parentOf(path);
    if (this.entries.get(parent)?.type !== "folder") throw new Error(`ENOENT: parent of ${path}`);
  }

  async write(path: string, data: string) {
    this.writeEntry(path, data);
  }

  async writeBinary(path: string, data: ArrayBuffer) {
    this.writeEntry(path, data);
  }

  private writeEntry(path: string, data: string | ArrayBuffer) {
    this.assertParent(path);
    const existing = this.entries.get(path);
    if (existing?.type === "folder") throw new Error(`EISDIR: ${path}`);
    const t = this.now();
    this.entries.set(path, { type: "file", data, ctime: existing?.ctime ?? t, mtime: t });
  }

  async mkdir(path: string) {
    if (this.entries.has(path)) return;
    const parent = this.parentOf(path);
    if (!this.entries.has(parent)) await this.mkdir(parent);
    const t = this.now();
    this.entries.set(path, { type: "folder", ctime: t, mtime: t });
  }

  async remove(path: string) {
    this.file(path);
    this.entries.delete(path);
  }

  async rmdir(path: string, recursive: boolean) {
    const children = [...this.entries.keys()].filter((p) => p.startsWith(path + "/"));
    if (children.length && !recursive) throw new Error(`ENOTEMPTY: ${path}`);
    for (const c of children) this.entries.delete(c);
    this.entries.delete(path);
  }

  async rename(from: string, to: string) {
    if (!this.entries.has(from)) throw new Error(`ENOENT: ${from}`);
    if (this.entries.has(to) && from.toLowerCase() !== to.toLowerCase()) {
      throw new Error(`EEXIST: ${to}`);
    }
    this.assertParent(to);
    const moved: [string, MemEntry][] = [];
    for (const [p, e] of this.entries) {
      if (p === from || p.startsWith(from + "/")) moved.push([p, e]);
    }
    for (const [p] of moved) this.entries.delete(p);
    for (const [p, e] of moved) this.entries.set(to + p.slice(from.length), e);
  }

  async trashSystem() {
    return false;
  }

  watch(onChange: (change: AdapterChange) => void) {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }

  // ----- helpers to simulate other programs changing the vault -----

  async externalWrite(path: string, data: string) {
    const existed = this.entries.has(path);
    const parent = this.parentOf(path);
    if (!this.entries.has(parent)) await this.mkdir(parent);
    this.writeEntry(path, data);
    this.emit({ type: existed ? "modified" : "created", kind: "file", path });
  }

  async externalDelete(path: string) {
    const e = this.entries.get(path);
    if (!e) return;
    if (e.type === "folder") await this.rmdir(path, true);
    else this.entries.delete(path);
    this.emit({ type: "deleted", kind: e.type, path });
  }

  private emit(c: AdapterChange) {
    for (const l of this.listeners) l(c);
  }
}
