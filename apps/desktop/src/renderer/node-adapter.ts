// Vault storage on the local disk, using Node's fs. Runs in the (privileged) renderer.

import type * as FsP from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as PathT from "node:path";
import type { AdapterChange, DataAdapter, ListedFiles, Stat } from "@tessera-notes/core";

import { nodeRequire } from "./node";

export interface NodeAdapterDeps {
  fs?: typeof Fs;
  fsp?: typeof FsP;
  path?: typeof PathT;
  /** Moves a file to the OS trash. Provided by the main process on desktop. */
  trash?: (absolutePath: string) => Promise<boolean>;
}

const TMP_PREFIX = ".tessera-tmp-";

export class NodeFsAdapter implements DataAdapter {
  private readonly fs: typeof Fs;
  private readonly fsp: typeof FsP;
  private readonly p: typeof PathT;
  private readonly trashFn?: (absolutePath: string) => Promise<boolean>;

  constructor(
    readonly basePath: string,
    deps: NodeAdapterDeps = {},
  ) {
    this.fs = deps.fs ?? nodeRequire<typeof Fs>("node:fs");
    this.fsp = deps.fsp ?? nodeRequire<typeof FsP>("node:fs/promises");
    this.p = deps.path ?? nodeRequire<typeof PathT>("node:path");
    this.trashFn = deps.trash;
  }

  getName() {
    return this.p.basename(this.basePath);
  }

  /** Absolute path for a vault path. Refuses paths that escape the vault. */
  getFullPath(path: string): string {
    const rel = path === "/" ? "" : path;
    const full = this.p.resolve(this.basePath, rel);
    const base = this.p.resolve(this.basePath);
    if (full !== base && !full.startsWith(base + this.p.sep)) {
      throw new Error(`Path is outside the vault: ${path}`);
    }
    return full;
  }

  private toVaultPath(full: string): string {
    return this.p.relative(this.basePath, full).split(this.p.sep).join("/");
  }

  async exists(path: string) {
    try {
      await this.fsp.access(this.getFullPath(path));
      return true;
    } catch {
      return false;
    }
  }

  async stat(path: string): Promise<Stat | null> {
    try {
      const st = await this.fsp.stat(this.getFullPath(path));
      return {
        type: st.isDirectory() ? "folder" : "file",
        ctime: Math.round(st.birthtimeMs || st.ctimeMs),
        mtime: Math.round(st.mtimeMs),
        size: st.size,
      };
    } catch {
      return null;
    }
  }

  async list(path: string): Promise<ListedFiles> {
    const dir = this.getFullPath(path);
    const entries = await this.fsp.readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    const folders: string[] = [];
    for (const e of entries) {
      if (e.name.startsWith(TMP_PREFIX)) continue;
      const vp = path === "/" || path === "" ? e.name : `${path}/${e.name}`;
      if (e.isDirectory()) folders.push(vp);
      else if (e.isFile()) files.push(vp);
      else if (e.isSymbolicLink()) {
        const st = await this.stat(vp);
        if (st?.type === "folder") folders.push(vp);
        else if (st) files.push(vp);
      }
    }
    return { files, folders };
  }

  async read(path: string) {
    return this.fsp.readFile(this.getFullPath(path), "utf8");
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const buf = await this.fsp.readFile(this.getFullPath(path));
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }

  async write(path: string, data: string) {
    await this.atomicWrite(path, data);
  }

  async writeBinary(path: string, data: ArrayBuffer) {
    await this.atomicWrite(path, new Uint8Array(data));
  }

  /** Write to a temp file in the same folder, flush it to disk, then rename over the target. */
  private async atomicWrite(path: string, data: string | Uint8Array) {
    const full = this.getFullPath(path);
    const dir = this.p.dirname(full);
    const tmp = this.p.join(
      dir,
      `${TMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    let mode: number | undefined;
    try {
      mode = (await this.fsp.stat(full)).mode;
    } catch {
      mode = undefined;
    }
    const fh = await this.fsp.open(tmp, "w", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await this.fsp.rename(tmp, full);
    } catch (err) {
      await this.fsp.rm(tmp, { force: true });
      throw err;
    }
  }

  async mkdir(path: string) {
    await this.fsp.mkdir(this.getFullPath(path), { recursive: true });
  }

  async remove(path: string) {
    await this.fsp.unlink(this.getFullPath(path));
  }

  async rmdir(path: string, recursive: boolean) {
    if (recursive) await this.fsp.rm(this.getFullPath(path), { recursive: true });
    else await this.fsp.rmdir(this.getFullPath(path));
  }

  async rename(from: string, to: string) {
    const src = this.getFullPath(from);
    const dst = this.getFullPath(to);
    if (src.toLowerCase() !== dst.toLowerCase() && (await this.exists(to))) {
      throw new Error(`Destination already exists: ${to}`);
    }
    await this.fsp.rename(src, dst);
  }

  async trashSystem(path: string) {
    if (!this.trashFn) return false;
    return this.trashFn(this.getFullPath(path));
  }

  /**
   * Watch the vault recursively. Raw fs events are coalesced per path, then classified by
   * checking what is on disk.
   */
  watch(onChange: (change: AdapterChange) => void): () => void {
    const known = new Map<string, "file" | "folder">();
    const pending = new Map<string, ReturnType<typeof setTimeout>>();

    const classify = async (vp: string) => {
      const st = await this.stat(vp);
      const before = known.get(vp);
      if (!st) {
        if (before) {
          known.delete(vp);
          for (const k of [...known.keys()]) if (k.startsWith(vp + "/")) known.delete(k);
          onChange({ type: "deleted", kind: before, path: vp });
        } else {
          onChange({ type: "deleted", kind: "file", path: vp });
        }
        return;
      }
      known.set(vp, st.type);
      if (st.type === "folder") {
        if (!before) {
          onChange({ type: "created", kind: "folder", path: vp });
          // Files moved in with the folder produce no events of their own.
          const walk = async (dir: string) => {
            const l = await this.list(dir).catch(() => ({ files: [], folders: [] }));
            for (const f of l.folders) {
              known.set(f, "folder");
              onChange({ type: "created", kind: "folder", path: f });
              await walk(f);
            }
            for (const f of l.files) {
              known.set(f, "file");
              onChange({ type: "created", kind: "file", path: f });
            }
          };
          await walk(vp);
        }
        return;
      }
      onChange({ type: before ? "modified" : "created", kind: "file", path: vp });
    };

    // Seed with the current tree so we can tell creates from modifies.
    const seed = async (dir: string) => {
      const l = await this.list(dir).catch(() => ({ files: [], folders: [] }));
      for (const f of l.files) known.set(f, "file");
      for (const f of l.folders) {
        known.set(f, "folder");
        await seed(f);
      }
    };
    const ready = seed("/");

    const watcher = this.fs.watch(this.basePath, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const vp = String(filename).split(this.p.sep).join("/");
      if (vp.split("/").some((s) => s.startsWith(TMP_PREFIX))) return;
      clearTimeout(pending.get(vp));
      pending.set(
        vp,
        setTimeout(() => {
          pending.delete(vp);
          void ready.then(() => classify(vp));
        }, 60),
      );
    });

    return () => {
      watcher.close();
      for (const t of pending.values()) clearTimeout(t);
    };
  }

  /** Vault path for an absolute path inside the vault, or null. */
  vaultPathOf(full: string): string | null {
    const rel = this.toVaultPath(full);
    return rel.startsWith("..") ? null : rel;
  }
}
