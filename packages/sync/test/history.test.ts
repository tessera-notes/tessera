import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { b64u, canonicalJson, encrypt, newAccount, randomId, sha256, sign } from "../src/crypto";
import { deletedFiles, fileVersions, readVersion } from "../src/history";
import { CHANGE_DOMAIN } from "../src/records";
import { loadVaultKeys, TrustError } from "../src/vault-keys";
import { createRemote, device, newUser, type Device } from "./helpers/devices";
import { memberOf, rotate } from "./helpers/sharing";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
const devices: Device[] = [];
const te = new TextEncoder();
const td = new TextDecoder();

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, { name: "x", platform: "test" });
});
afterEach(async () => {
  for (const d of devices.splice(0)) await d.engine?.stop();
});
afterAll(() => server.stop());

async function setup(files: Record<string, string>) {
  const user = await newUser(server);
  const a = await device(server, user, "Laptop", files);
  devices.push(a);
  const vaultId = await createRemote(a);
  const keys = () => loadVaultKeys(a.account.api, a.account, vaultId);
  return { a, vaultId, keys, email: user.email };
}

async function idOf(d: Device, vaultId: string, path: string): Promise<string> {
  const st = (await d.state.load(vaultId))!;
  return Object.entries(st.files).find(([, f]) => f.path === path)![0];
}

async function edit(d: Device, path: string, text: string) {
  await d.vault.modify(d.vault.getFileByPath(path)!, text);
  await d.engine!.syncNow();
}

async function remove(d: Device, path: string) {
  await d.vault.delete(d.vault.getFileByPath(path)!);
  await d.engine!.syncNow();
}

/** Commit a change to `fileId` that the server accepts but whose signature is
 * not the author's: its metadata still decrypts. */
async function forge(d: Device, vaultId: string, key: Uint8Array, fileId: string, baseVersion: number, path: string, deleted: boolean) {
  const { keys: mallory } = await newAccount("mallory");
  const version = baseVersion + 1;
  const meta = encrypt(
    key,
    te.encode(canonicalJson({ path, kind: "file", size: 7, mtime: 1, sha256: null, blobId: null })),
    `${vaultId}|${fileId}|${version}`,
  );
  const record = {
    vaultId, fileId, version, baseVersion, epoch: 1, deleted, metaHash: b64u(sha256(meta)), contentHash: null,
    userId: d.account.userId, membershipVersion: 1,
  };
  const [res] = await d.account.api.commit(vaultId, [
    {
      fileId, baseVersion, epoch: 1, deleted, meta: b64u(meta), contentBlobId: null, membershipVersion: 1,
      signature: b64u(sign(CHANGE_DOMAIN, record, mallory.signPrivate)),
    },
  ]);
  expect(res!.ok).toBe(true);
}

describe("history", () => {
  it("lists versions with verified authors", async () => {
    const { a, vaultId, keys, email } = await setup({ "a.md": "one" });
    await edit(a, "a.md", "one two");
    const fileId = await idOf(a, vaultId, "a.md");
    const k = await keys();
    const versions = await fileVersions(a.account.api, a.account, k, fileId);
    expect(versions.map((v) => [v.version, v.path, v.size, v.deleted, v.verified])).toEqual([
      [1, "a.md", 3, false, true],
      [2, "a.md", 7, false, true],
    ]);
    for (const v of versions) {
      expect(v.author).toEqual({ userId: a.account.userId, email });
      expect(v.deviceId).not.toBe("");
      expect(v.time).toBeGreaterThan(0);
    }
    expect(await fileVersions(a.account.api, a.account, k, randomId())).toEqual([]);

    // Without the member list the versions still verify, only unnamed.
    const api = new SyncApi(server.url);
    api.token = a.account.api.token;
    api.members = async () => {
      throw new Error("no member list");
    };
    const unnamed = await fileVersions(api, a.account, k, fileId);
    expect(unnamed.map((v) => [v.author, v.verified])).toEqual([
      [{ userId: a.account.userId }, true],
      [{ userId: a.account.userId }, true],
    ]);
  });

  it("reads an old version under an old epoch after rotation", async () => {
    const { a, vaultId, keys } = await setup({ "a.md": "under epoch one\n" });
    await rotate(a.account, vaultId, 2, 1, [memberOf(a.account)]);
    await edit(a, "a.md", "under epoch two\n");
    const fileId = await idOf(a, vaultId, "a.md");
    const k = await keys();
    expect((await a.account.api.versions(vaultId, fileId)).map((c) => c.epoch)).toEqual([1, 2]);
    const versions = await fileVersions(a.account.api, a.account, k, fileId);
    expect(versions.map((v) => v.verified)).toEqual([true, true]);
    expect(td.decode(await readVersion(a.account.api, k, versions[0]!))).toBe("under epoch one\n");
    expect(td.decode(await readVersion(a.account.api, k, versions[1]!))).toBe("under epoch two\n");
  });

  it("lists deleted files with their last content", async () => {
    const { a, vaultId, keys } = await setup({ "gone.md": "first", "kept.md": "kept", "forged.md": "still here" });
    await edit(a, "gone.md", "last words");
    const goneId = await idOf(a, vaultId, "gone.md");
    const forgedId = await idOf(a, vaultId, "forged.md");
    await remove(a, "gone.md");
    const k = await keys();
    // A deletion that does not verify is not a deletion.
    await forge(a, vaultId, k.epochs.get(1)!, forgedId, 1, "forged.md", true);
    expect((await a.account.api.deleted(vaultId)).map((d) => d.fileId).sort()).toEqual([goneId, forgedId].sort());

    const deleted = await deletedFiles(a.account.api, a.account, k);
    expect(deleted.map((d) => [d.fileId, d.path, d.lastVersion.version, d.lastVersion.verified])).toEqual([
      [goneId, "gone.md", 2, true],
    ]);
    const all = await fileVersions(a.account.api, a.account, k, goneId);
    expect(all.map((v) => [v.deleted, v.verified])).toEqual([[false, true], [false, true], [true, true]]);
    expect(deleted[0]!.deletedAt).toBe(all[2]!.time);
    expect([deleted[0]!.deletion.version, deleted[0]!.deletion.verified, deleted[0]!.deletion.author.userId]).toEqual([3, true, a.account.userId]);
    expect(td.decode(await readVersion(a.account.api, k, deleted[0]!.lastVersion))).toBe("last words");
    await expect(readVersion(a.account.api, k, all[2]!)).rejects.toThrow(/no content/);
  });

  it("leaves deleted folders out of the deleted files", async () => {
    const { a, vaultId, keys } = await setup({ "Dir/inner.md": "inner" });
    await remove(a, "Dir/inner.md");
    await a.vault.delete(a.vault.getFolderByPath("Dir")!);
    await a.engine!.syncNow();
    expect((await a.account.api.deleted(vaultId)).length).toBe(2);
    const deleted = await deletedFiles(a.account.api, a.account, await keys());
    expect(deleted.map((d) => [d.path, d.lastVersion.kind])).toEqual([["Dir/inner.md", "file"]]);
  });

  it("a forged version is listed as unverified", async () => {
    const { a, vaultId, keys } = await setup({ "a.md": "real" });
    const fileId = await idOf(a, vaultId, "a.md");
    const k = await keys();
    await forge(a, vaultId, k.epochs.get(1)!, fileId, 1, "evil.md", false);
    // One whose metadata does not decrypt either.
    await forge(a, vaultId, new Uint8Array(32), fileId, 2, "unreadable.md", false);

    const versions = await fileVersions(a.account.api, a.account, k, fileId);
    expect(versions.map((v) => [v.version, v.verified, v.path, v.size])).toEqual([
      [1, true, "a.md", 4],
      [2, false, "evil.md", 7],
      [3, false, "", 0],
    ]);
    await expect(readVersion(a.account.api, k, versions[1]!)).rejects.toThrow(TrustError);
    // The flag alone is not trusted: the change is checked again.
    await expect(readVersion(a.account.api, k, { ...versions[1]!, verified: true })).rejects.toThrow(TrustError);
  });
});
