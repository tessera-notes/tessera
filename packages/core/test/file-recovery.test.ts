import { expect, test } from "vitest";
import { FileRecovery, MemoryAdapter, MemorySnapshotStore, Vault } from "../src/index";

test("snapshots respect the interval, skip unchanged content, and prune", async () => {
  let now = 1_000_000;
  const vault = new Vault(new MemoryAdapter({ "a.md": "v1", "b.png": "x" }));
  await vault.load();
  const store = new MemorySnapshotStore();
  const rec = new FileRecovery(
    vault,
    store,
    () => ({ intervalMinutes: 5, keepDays: 1 }),
    () => now,
  );
  const a = vault.getFileByPath("a.md")!;

  expect(await rec.maybeSnapshot(a)).toBe(true);
  expect(await rec.maybeSnapshot(a)).toBe(false); // unchanged
  await vault.modify(a, "v2");
  expect(await rec.maybeSnapshot(a)).toBe(false); // too soon
  now += 5 * 60000;
  expect(await rec.maybeSnapshot(a)).toBe(true);
  expect(await rec.maybeSnapshot(vault.getFileByPath("b.png")!)).toBe(false);
  expect((await rec.list("a.md")).map((s) => s.content)).toEqual(["v2", "v1"]);

  now += 86400000 + 1;
  await rec.prune();
  expect(await rec.list("a.md")).toEqual([]);
});

test("a forced snapshot ignores the interval", async () => {
  const vault = new Vault(new MemoryAdapter({ "a.md": "v1" }));
  await vault.load();
  const store = new MemorySnapshotStore();
  const rec = new FileRecovery(
    vault,
    store,
    () => ({ intervalMinutes: 60, keepDays: 7 }),
    () => 5,
  );
  await rec.snapshotContent("a.md", "one");
  await rec.snapshotContent("a.md", "two", true);
  expect((await store.list("a.md")).length).toBe(2);
});
