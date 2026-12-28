import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { VaultExistsError } from "@tessera-notes/ui/vault-create";
import { createVaultDir } from "../src/main/vault-folders";

let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-vf-"));
});
afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe("createVaultDir", () => {
  test("creates the folder and returns its path", async () => {
    const p = await createVaultDir(dir, "My notes", "linux");
    expect(p).toBe(path.join(dir, "My notes"));
    expect((await fsp.stat(p)).isDirectory()).toBe(true);
  });

  test("refuses an existing folder, leaving its contents alone", async () => {
    await fsp.mkdir(path.join(dir, "Old"));
    await fsp.writeFile(path.join(dir, "Old", "a.md"), "keep");
    await expect(createVaultDir(dir, "Old", "linux")).rejects.toBeInstanceOf(VaultExistsError);
    expect(await fsp.readFile(path.join(dir, "Old", "a.md"), "utf8")).toBe("keep");
  });

  test("refuses a name taken by a file", async () => {
    await fsp.writeFile(path.join(dir, "Taken"), "x");
    await expect(createVaultDir(dir, "Taken", "linux")).rejects.toBeInstanceOf(VaultExistsError);
  });

  test("validates the name again", async () => {
    await expect(createVaultDir(dir, "../escape", "linux")).rejects.toThrow();
    await expect(createVaultDir(dir, "a/b", "linux")).rejects.toThrow("/");
    await expect(createVaultDir(dir, "", "linux")).rejects.toThrow("Enter a name");
  });
});

describe("createVaultDir with a missing parent", () => {
  test("makes the parent folder too (a desktop with no Documents folder yet)", async () => {
    const parent = path.join(dir, "Documents");
    const p = await createVaultDir(parent, "Tessera Vault", "linux");
    expect((await fsp.stat(p)).isDirectory()).toBe(true);
  });
});
