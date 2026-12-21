// Vault storage on Android through Capacitor's Filesystem plugin, using absolute file:// paths
// (the app has "all files access", so vaults can live in shared storage).

import type { AdapterChange, DataAdapter, ListedFiles, Stat } from "@tessera-notes/core";
import { Encoding, Filesystem } from "@capacitor/filesystem";
import { TesseraStorage } from "./native";

const TMP_PREFIX = ".tessera-tmp-";

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export class CapacitorAdapter implements DataAdapter {
  /** `basePath` is an absolute path such as /storage/emulated/0/Documents/MyVault */
  constructor(readonly basePath: string) {}

  getName() {
    return this.basePath.split("/").filter(Boolean).pop() ?? "Vault";
  }

  full(path: string): string {
    if (path.split("/").includes("..")) throw new Error(`Path is outside the vault: ${path}`);
    const rel = path === "/" ? "" : `/${path}`;
    return `file://${this.basePath}${rel}`;
  }

  async exists(path: string) {
    return (await this.stat(path)) !== null;
  }

  async stat(path: string): Promise<Stat | null> {
    try {
      const st = await Filesystem.stat({ path: this.full(path) });
      return {
        type: st.type === "directory" ? "folder" : "file",
        ctime: Number(st.ctime ?? st.mtime),
        mtime: Number(st.mtime),
        size: Number(st.size),
      };
    } catch {
      return null;
    }
  }

  async list(path: string): Promise<ListedFiles> {
    const res = await Filesystem.readdir({ path: this.full(path) });
    const files: string[] = [];
    const folders: string[] = [];
    for (const e of res.files) {
      if (e.name.startsWith(TMP_PREFIX)) continue;
      const vp = path === "/" || path === "" ? e.name : `${path}/${e.name}`;
      (e.type === "directory" ? folders : files).push(vp);
    }
    return { files, folders };
  }

  async read(path: string) {
    const r = await Filesystem.readFile({ path: this.full(path), encoding: Encoding.UTF8 });
    return typeof r.data === "string" ? r.data : await r.data.text();
  }

  async readBinary(path: string) {
    const r = await Filesystem.readFile({ path: this.full(path) });
    return typeof r.data === "string" ? fromBase64(r.data) : await r.data.arrayBuffer();
  }

  async write(path: string, data: string) {
    await this.atomicWrite(path, (tmp) =>
      Filesystem.writeFile({ path: tmp, data, encoding: Encoding.UTF8 }),
    );
  }

  async writeBinary(path: string, data: ArrayBuffer) {
    await this.atomicWrite(path, (tmp) =>
      Filesystem.writeFile({ path: tmp, data: toBase64(data) }),
    );
  }

  private tmpFor(path: string) {
    const i = path.lastIndexOf("/");
    const dir = i < 0 ? "" : path.slice(0, i + 1);
    return `${dir}${TMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  /** Write to a temp file next to the target, then atomically move it over the target. */
  private async atomicWrite(path: string, writeTmp: (tmpUri: string) => Promise<unknown>) {
    const tmp = this.tmpFor(path);
    await writeTmp(this.full(tmp));
    try {
      await TesseraStorage.moveReplace({
        from: `${this.basePath}/${tmp}`,
        to: `${this.basePath}/${path}`,
      });
    } catch (e) {
      await Filesystem.deleteFile({ path: this.full(tmp) }).catch(() => {});
      throw e;
    }
  }

  async mkdir(path: string) {
    await Filesystem.mkdir({ path: this.full(path), recursive: true }).catch(async (e) => {
      if (!(await this.exists(path))) throw e;
    });
  }

  async remove(path: string) {
    await Filesystem.deleteFile({ path: this.full(path) });
  }

  async rmdir(path: string, recursive: boolean) {
    await Filesystem.rmdir({ path: this.full(path), recursive });
  }

  async rename(from: string, to: string) {
    if (from.toLowerCase() !== to.toLowerCase() && (await this.exists(to))) {
      throw new Error(`Destination already exists: ${to}`);
    }
    await Filesystem.rename({ from: this.full(from), to: this.full(to) });
  }

  async trashSystem() {
    return false;
  }

  // No watch(): Android has no reliable recursive watcher. The app rescans instead.
  watch?: (onChange: (change: AdapterChange) => void) => () => void;
}
