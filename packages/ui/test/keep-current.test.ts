import { FileRecovery, MemoryAdapter, MemorySnapshotStore, RECOVERY_DEFAULTS, Vault } from "@tessera-notes/core";
import { describe, expect, test } from "vitest";
import { overwriteKeeping } from "../src/sync/keep-current";

const bytes = (s: string) => new TextEncoder().encode(s);
const NOW = new Date(2026, 11, 25, 9, 5).getTime();
const BINARY = new Uint8Array([0, 1, 2, 3]);

async function setup() {
  const adapter = new MemoryAdapter();
  const vault = new Vault(adapter);
  await vault.load();
  const store = new MemorySnapshotStore();
  const recovery = new FileRecovery(vault, store, () => RECOVERY_DEFAULTS);
  return { adapter, vault, store, recovery };
}

describe("overwriteKeeping", () => {
  test("a text file is snapshotted before it is overwritten", async () => {
    const { adapter, vault, store, recovery } = await setup();
    const f = await vault.create("a.md", "current");
    expect(await overwriteKeeping(vault, recovery, f, bytes("old"), NOW)).toEqual({ snapshot: true });
    expect(await vault.read(f)).toBe("old");
    expect(store.items.map((s) => s.content)).toEqual(["current"]);
    expect(await adapter.exists(".trash")).toBe(false);
  });

  test("a binary restore keeps the old bytes in .trash", async () => {
    const { adapter, vault, recovery } = await setup();
    const f = await vault.createBinary("dir/a.bin", BINARY.slice().buffer);
    const kept = await overwriteKeeping(vault, recovery, f, new Uint8Array([9, 0]), NOW);
    expect(kept).toEqual({ trash: ".trash/a (before restore 202612250905).bin" });
    expect(new Uint8Array(await adapter.readBinary(".trash/a (before restore 202612250905).bin"))).toEqual(BINARY);
    expect(new Uint8Array(await vault.readBinary(f))).toEqual(new Uint8Array([9, 0]));
    // A second copy in the same minute does not replace the first.
    expect(await overwriteKeeping(vault, recovery, f, new Uint8Array([7, 0]), NOW)).toEqual({
      trash: ".trash/a (before restore 202612250905) 1.bin",
    });
  });

  test("text restored over binary content keeps the bytes in .trash", async () => {
    const { adapter, vault, recovery } = await setup();
    const f = await vault.createBinary("a.md", BINARY.slice().buffer);
    await overwriteKeeping(vault, recovery, f, bytes("words"), NOW);
    expect(new Uint8Array(await adapter.readBinary(".trash/a (before restore 202612250905).md"))).toEqual(BINARY);
  });

  test("a failing snapshot, or none at all, keeps a trash copy", async () => {
    for (const fail of [true, false]) {
      const { adapter, vault, store, recovery } = await setup();
      store.add = async () => {
        throw new Error("quota");
      };
      const f = await vault.create("a.md", "current");
      await overwriteKeeping(vault, fail ? recovery : null, f, bytes("old"), NOW);
      expect(await adapter.read(".trash/a (before restore 202612250905).md")).toBe("current");
      expect(await vault.read(f)).toBe("old");
    }
  });

  test("nothing is restored when the current content cannot be kept", async () => {
    const { adapter, vault } = await setup();
    const f = await vault.create("a.md", "current");
    adapter.writeBinary = async () => {
      throw new Error("disk full");
    };
    await expect(overwriteKeeping(vault, null, f, bytes("old"), NOW)).rejects.toThrow(/nothing was restored.*disk full/);
    expect(await vault.read(f)).toBe("current");
  });
});
