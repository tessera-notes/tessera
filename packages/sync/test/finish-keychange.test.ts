import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import { connectExistingVault, connectNewVault, SyncEngine } from "../src/engine";
import { finishKeyChange } from "../src/finish-keychange";
import { selfRekey } from "../src/keychange";
import { Keyring, type KeyNotice } from "../src/keyring";
import { acceptInvite, activatePending, createInvite, rotateEpoch } from "../src/sharing";
import { canWrite, createRemoteVault, decryptVaultName, loadVaultKeys, type VaultKeys } from "../src/vault-keys";
import { ALL_ON, device, fast, newUser, type Device } from "./helpers/devices";
import { headRecord, memberOf, rekeyRecord } from "./helpers/sharing";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
const devices: Device[] = [];
const NEW_PASSWORD = "the new password after a lost device";

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, { name: "x", platform: "test" });
});
afterEach(async () => {
  for (const d of devices.splice(0)) await d.engine?.stop();
});
afterAll(() => server.stop());

async function newDevice(user: { email: string; password: string }, name: string, files: Record<string, string> = {}) {
  const d = await device(server, user, name, files);
  devices.push(d);
  return d;
}

/** Connect a new vault with the device's keyring; returns its id. */
async function ownVault(d: Device, name: string, files: Record<string, string>): Promise<string> {
  for (const [path, text] of Object.entries(files)) await d.vault.create(path, text);
  await d.engine?.stop();
  const { engine, vaultId } = await connectNewVault({
    vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name, options: ALL_ON, name,
    keyring: await Keyring.load(d.account.api, d.account), ...fast,
  });
  d.engine = engine;
  return vaultId;
}

/** Connect an existing vault with the device's keyring. */
async function connect(d: Device, vaultId: string): Promise<SyncEngine> {
  await d.engine?.stop();
  d.engine = await connectExistingVault({
    vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name, options: ALL_ON, vaultId,
    keyring: await Keyring.load(d.account.api, d.account), ...fast,
  });
  return d.engine;
}

/** The vault's keys as `d` loads them, with its keyring's pin. */
async function keysOf(d: Device, vaultId: string): Promise<VaultKeys> {
  const ring = await Keyring.load(d.account.api, d.account);
  return loadVaultKeys(d.account.api, d.account, vaultId, ring.pinFor(vaultId));
}

/** `member` joins the vault `owner` owns, through the real invite flow. */
async function join(owner: Device, vaultId: string, member: Device, role: "editor" | "reader"): Promise<void> {
  const ring = await Keyring.load(owner.account.api, owner.account);
  const link = await createInvite(owner.account.api, owner.account, ring, await keysOf(owner, vaultId), "Shared", role);
  await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
  expect(await activatePending(owner.account.api, owner.account, ring, await keysOf(owner, vaultId))).toMatchObject({ activated: 1 });
}

const heads = async (d: Device, ids: string[]) => Promise.all(ids.map(async (id) => (await keysOf(d, id)).membershipVersion));

describe("finishKeyChange", () => {
  it("finishes a key change interrupted after the account keys were replaced", async () => {
    // The user owns "Mine" (shared with a reader) and "Archive" (connected
    // nowhere), and edits "Theirs", owned by someone else.
    const user = await newUser(server);
    const laptop = await newDevice(user, "Laptop");
    const mine = await ownVault(laptop, "Mine", { "mine.md": "my note\n" });
    const archive = (await createRemoteVault(laptop.account.api, laptop.account, "Archive")).vaultId;
    const laptopRing = await Keyring.load(laptop.account.api, laptop.account);
    laptopRing.pinOwnVault(archive, laptop.account);
    await laptopRing.save();
    const reader = await newDevice(await newUser(server), "Reader laptop");
    await join(laptop, mine, reader, "reader");
    const other = await newDevice(await newUser(server), "Owner laptop");
    const theirs = await ownVault(other, "Theirs", { "theirs.md": "their note\n" });
    await join(other, theirs, laptop, "editor");
    await laptop.engine!.stop();
    const oldKeys = laptop.account.keys;

    // Keys replaced, then the laptop is gone before it finishes anything.
    await laptop.account.replaceKeys(user.password, NEW_PASSWORD);
    await expect(laptop.account.api.vaults()).resolves.toHaveLength(3);
    const before = await heads(laptop, [mine, archive, theirs]);

    // Another device logs in with the new password: it holds the old keys
    // as previous keys, and reads every vault with them meanwhile.
    const relogin = { email: user.email, password: NEW_PASSWORD };
    const phone = await newDevice(relogin, "Phone");
    const phoneTheirs = await newDevice(relogin, "Phone, second folder");
    expect(phone.account.previousKeys.map((k) => k.signPublic)).toContainEqual(oldKeys.signPublic);
    for (const [id, name] of [[mine, "Mine"], [archive, "Archive"], [theirs, "Theirs"]] as const) {
      const k = await keysOf(phone, id);
      expect(k.awaitingRekey).toBe(true);
      expect(canWrite(k)).toBe(false);
      const summary = (await phone.account.api.vaults()).find((v) => v.id === id)!;
      expect(decryptVaultName(k, summary.encName)).toBe(name);
    }
    await other.vault.create("while-waiting.md", "written while waiting\n");
    await other.engine!.syncNow();
    // The other owner's devices are offline for now.
    await other.engine!.stop();
    await connect(phoneTheirs, theirs);
    expect(await phoneTheirs.adapter.read("theirs.md")).toBe("their note\n");
    expect(await phoneTheirs.adapter.read("while-waiting.md")).toBe("written while waiting\n");

    // One call finishes the vaults the user owns and asks for the other.
    const result = await finishKeyChange(phone.account.api, phone.account, []);
    expect(result).toEqual({ pending: 1, warnings: [], notices: [] });
    const ring = await Keyring.load(phone.account.api, phone.account);
    for (const id of [mine, archive]) {
      const k = await keysOf(phone, id);
      expect(k).toMatchObject({ awaitingRekey: false, needsRotation: false });
      expect(canWrite(k)).toBe(true);
      expect(k.ownerSignPublic).toEqual(phone.account.keys.signPublic);
      expect(ring.pinFor(id)).toEqual({ ownerId: phone.account.userId, ownerSignPublic: phone.account.keys.signPublic });
    }
    expect((await keysOf(phone, theirs)).awaitingRekey).toBe(true);
    expect(await other.account.api.keyChanges(theirs)).toMatchObject([{ userId: phone.account.userId, kind: "rekey" }]);
    // The reader follows the owner's new key.
    expect((await keysOf(reader, mine)).ownerSignPublic).toEqual(phone.account.keys.signPublic);

    // The owner's device accepts when it syncs again.
    await connect(other, theirs);
    const accepted = await keysOf(phone, theirs);
    expect(accepted.awaitingRekey).toBe(false);
    expect(canWrite(accepted)).toBe(true);

    // Nothing is left: a second call changes no vault.
    const after = await heads(phone, [mine, archive, theirs]);
    expect(after.map((v, i) => v - before[i]!)).toEqual([1, 1, 1]);
    expect(await finishKeyChange(phone.account.api, phone.account, [])).toEqual({ pending: 0, warnings: [], notices: [] });
    expect(await heads(phone, [mine, archive, theirs])).toEqual(after);

    // The phone reads and writes both vaults with the new keys.
    await connect(phone, mine);
    expect(await phone.adapter.read("mine.md")).toBe("my note\n");
    await phone.vault.create("from-phone.md", "written after the change\n");
    await phone.engine!.syncNow();
    expect(phone.engine!.status.errors).toEqual([]);
    await phoneTheirs.vault.create("edit.md", "an edit\n");
    await phoneTheirs.engine!.syncNow();
    expect(phoneTheirs.engine!.status.errors).toEqual([]);
    await other.engine!.syncNow();
    expect(await other.adapter.read("edit.md")).toBe("an edit\n");
    await connect(reader, mine);
    expect(await reader.adapter.read("from-phone.md")).toBe("written after the change\n");
  });

  it("keeps the notices collected before a later vault stops it", async () => {
    // The user owns two vaults; a member of the first replaced keys, and
    // that vault recorded it without this account's keyring following yet.
    const user = await newUser(server);
    const laptop = await newDevice(user, "Laptop");
    const first = await ownVault(laptop, "First", { "a.md": "a\n" });
    await laptop.engine!.stop();
    const second = (await createRemoteVault(laptop.account.api, laptop.account, "Second")).vaultId;
    const laptopRing = await Keyring.load(laptop.account.api, laptop.account);
    laptopRing.pinOwnVault(second, laptop.account);
    await laptopRing.save();
    const member = await newDevice(await newUser(server), "Member laptop");
    await join(laptop, first, member, "editor");
    const old = memberOf(member.account);
    await member.account.replaceKeys("engine test password", "the member's new password");
    const entry = rekeyRecord(await headRecord(laptop.account.api, first), old, memberOf(member.account), "editor", member.account.keys, laptop.account.keys);
    await laptop.account.api.appendMembership(first, entry);
    await laptop.account.replaceKeys(user.password, NEW_PASSWORD);

    // The first vault is listed first; once its new epoch is posted, the
    // second one can no longer be reached.
    let cut = false;
    const api = new SyncApi(laptop.account.api.baseUrl, async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (cut && url.includes(`/vaults/${second}`)) throw new TypeError("network down");
      const res = await fetch(input, init);
      if (method === "POST" && url.endsWith(`/vaults/${first}/epochs`) && res.ok) cut = true;
      if (method === "GET" && /\/vaults$/.test(url)) {
        const listed = (await res.json()) as { id: string }[];
        listed.sort((a, b) => (a.id === first ? -1 : b.id === first ? 1 : 0));
        return new Response(JSON.stringify(listed), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return res;
    });
    api.token = laptop.account.api.token;
    const notices: KeyNotice[] = [];
    await expect(finishKeyChange(api, laptop.account, notices)).rejects.toMatchObject({ code: "network" });
    expect(cut).toBe(true);
    const now = { boxPublic: member.account.keys.boxPublic, signPublic: member.account.keys.signPublic };
    expect(notices).toEqual([{ userId: member.account.userId, old: { boxPublic: old.boxPublic, signPublic: old.signPublic }, new: now, at: expect.any(Number) }]);
    expect((await Keyring.load(laptop.account.api, laptop.account)).pins.get(member.account.userId)).toMatchObject(now);
  });

  it("warns about each listed vault it skips", async () => {
    const owner = await newDevice(await newUser(server), "Owner laptop");
    const vaultId = await ownVault(owner, "Shared", { "a.md": "a\n" });
    await owner.engine!.stop();
    const user = await newUser(server);
    const laptop = await newDevice(user, "Laptop");
    const ring = await Keyring.load(owner.account.api, owner.account);
    const link = await createInvite(owner.account.api, owner.account, ring, await keysOf(owner, vaultId), "Shared", "editor");
    await acceptInvite(laptop.account.api, laptop.account, await Keyring.load(laptop.account.api, laptop.account), link);
    await laptop.account.replaceKeys(user.password, NEW_PASSWORD);
    // Pending: not added yet.
    const pending = await finishKeyChange(laptop.account.api, laptop.account, []);
    expect(pending.pending).toBe(0);
    expect(pending.warnings).toHaveLength(1);
    // No pin for it on this account any more.
    const mine = await Keyring.load(laptop.account.api, laptop.account);
    mine.vaults.delete(vaultId);
    await mine.save();
    const unpinned = await finishKeyChange(laptop.account.api, laptop.account, []);
    expect(unpinned.warnings).toHaveLength(1);
  });

  it("cleans up the invite marks a partial own rekey left", async () => {
    const user = await newUser(server);
    const laptop = await newDevice(user, "Laptop");
    const vaultId = await ownVault(laptop, "Mine", { "mine.md": "my note\n" });
    await laptop.engine!.stop();
    const api = laptop.account.api;
    await createInvite(api, laptop.account, await Keyring.load(api, laptop.account), await keysOf(laptop, vaultId), "Mine", "editor");
    const oldPin = (await Keyring.load(api, laptop.account)).pinFor(vaultId);
    await laptop.account.replaceKeys(user.password, NEW_PASSWORD);

    // The own rekey stops before its rotation, and another rotation (as an
    // engine's for a vault that needs one) makes the new epoch: the marks
    // stay and the pin still names the old key.
    const failing = new SyncApi(api.baseUrl, async (input, init) =>
      (init?.method ?? "GET") === "POST" && String(input).endsWith("/epochs")
        ? new Response(JSON.stringify({ error: "internal" }), { status: 500, headers: { "Content-Type": "application/json" } })
        : fetch(input, init),
    );
    failing.token = api.token;
    const ring = await Keyring.load(api, laptop.account);
    await expect(selfRekey(failing, laptop.account, ring, await keysOf(laptop, vaultId), [])).rejects.toThrow(SyncApiError);
    await rotateEpoch(api, laptop.account, ring, await keysOf(laptop, vaultId), []);
    const left = await Keyring.load(api, laptop.account);
    expect([...left.invites.values()].map((i) => i.revoking)).toEqual([true]);
    expect(left.pinFor(vaultId)).toEqual(oldPin);
    expect(canWrite(await keysOf(laptop, vaultId))).toBe(true);

    expect(await finishKeyChange(api, laptop.account, [])).toEqual({ pending: 0, warnings: [], notices: [] });
    const stored = await Keyring.load(api, laptop.account);
    expect([...stored.invites.values()]).toEqual([]);
    expect(stored.pinFor(vaultId)).toEqual({ ownerId: laptop.account.userId, ownerSignPublic: laptop.account.keys.signPublic });
    expect(await api.listInvites(vaultId)).toEqual([]);
    expect(canWrite(await keysOf(laptop, vaultId))).toBe(true);
  });
});
