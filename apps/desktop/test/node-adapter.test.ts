import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MetadataCache, Vault, type AdapterChange } from "@tessera-notes/core";
import { NodeFsAdapter } from "../src/renderer/node-adapter";

let dir: string;
let adapter: NodeFsAdapter;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-test-"));
  adapter = new NodeFsAdapter(dir, { fs, fsp, path });
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("NodeFsAdapter", () => {
  test("write, read, list, stat", async () => {
    await adapter.mkdir("a/b");
    await adapter.write("a/b/n.md", "héllo");
    expect(await adapter.read("a/b/n.md")).toBe("héllo");
    expect(await adapter.list("a")).toEqual({ files: [], folders: ["a/b"] });
    const st = await adapter.stat("a/b/n.md");
    expect(st?.type).toBe("file");
    expect(st?.size).toBe(6);
    expect(await adapter.stat("nope")).toBeNull();
  });

  test("writes are atomic and leave no temp files", async () => {
    await adapter.write("n.md", "one");
    await adapter.write("n.md", "two");
    expect(await fsp.readdir(dir)).toEqual(["n.md"]);
    expect(await adapter.read("n.md")).toBe("two");
  });

  test("writing keeps byte-exact content including CRLF and BOM", async () => {
    const text = "\ufeffa\r\nb\r\n";
    await adapter.write("n.md", text);
    expect(await fsp.readFile(path.join(dir, "n.md"), "utf8")).toBe(text);
  });

  test("binary round trip", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await adapter.writeBinary("b.bin", bytes.buffer);
    expect(new Uint8Array(await adapter.readBinary("b.bin"))).toEqual(bytes);
  });

  test("refuses paths outside the vault", async () => {
    await expect(adapter.read("../etc/passwd")).rejects.toThrow(/outside the vault/);
  });

  test("rename refuses to overwrite but allows case changes", async () => {
    await adapter.write("a.md", "a");
    await adapter.write("b.md", "b");
    await expect(adapter.rename("a.md", "b.md")).rejects.toThrow();
    await adapter.rename("a.md", "A.md");
    expect(await adapter.read("A.md")).toBe("a");
  });

  test("vault on real disk: load, create, rename", async () => {
    await fsp.mkdir(path.join(dir, ".obsidian"));
    await fsp.writeFile(path.join(dir, ".obsidian/app.json"), "{}");
    await fsp.writeFile(path.join(dir, "x.md"), "[[y]]");
    const vault = new Vault(adapter);
    await vault.load();
    const cache = new MetadataCache(vault);
    await cache.initialize();
    expect(vault.getFiles().map((f) => f.path)).toEqual(["x.md"]);
    await vault.create("y.md", "");
    expect(cache.resolvedLinks["x.md"]).toEqual({ "y.md": 1 });
    vault.close();
  });

  test("watcher reports external create, modify, delete", async () => {
    await adapter.write("a.md", "1");
    const seen: AdapterChange[] = [];
    const stop = adapter.watch((c) => seen.push(c));
    await wait(100);
    await fsp.writeFile(path.join(dir, "b.md"), "new");
    await wait(250);
    await fsp.writeFile(path.join(dir, "a.md"), "2");
    await wait(250);
    await fsp.unlink(path.join(dir, "b.md"));
    await wait(250);
    stop();
    expect(seen).toEqual([
      { type: "created", kind: "file", path: "b.md" },
      { type: "modified", kind: "file", path: "a.md" },
      { type: "deleted", kind: "file", path: "b.md" },
    ]);
  });

  test("watcher reports files inside a folder moved into the vault", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-out-"));
    await fsp.mkdir(path.join(outside, "f/g"), { recursive: true });
    await fsp.writeFile(path.join(outside, "f/g/n.md"), "x");
    const seen: AdapterChange[] = [];
    const stop = adapter.watch((c) => seen.push(c));
    await wait(100);
    await fsp.rename(path.join(outside, "f"), path.join(dir, "f"));
    await wait(300);
    stop();
    await fsp.rm(outside, { recursive: true, force: true });
    expect(seen).toContainEqual({ type: "created", kind: "file", path: "f/g/n.md" });
  });
});
