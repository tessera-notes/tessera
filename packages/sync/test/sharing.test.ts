import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import sodium from "libsodium-wrappers-sumo";
import { b64u, canonicalJson, encrypt, fromB64u, randomBytes, randomId, sodiumReady } from "../src/crypto";
import { connectExistingVault, connectNewVault, SyncEngine } from "../src/engine";
import { KeyChangedError, Keyring } from "../src/keyring";
import type { InviteSummary } from "../src/protocol";
import { normalizeServerUrl } from "../src/server-url";
import { acceptInvite, activatePending, createInvite, InviteError, parseInviteLink } from "../src/sharing";
import { canWrite, loadVaultKeys, type VaultKeys } from "../src/vault-keys";
import { ALL_ON, createRemote, device, fast, joinRemote, newUser, type Device } from "./helpers/devices";
import { MemorySyncState } from "../src/state";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
const devices: Device[] = [];
const DAY = 86_400_000;

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, {
    name: "setup",
    platform: "test",
  });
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

/** An owner with a vault holding one note, its keyring and verified keys. */
async function ownerVault(name = "Team notes") {
  const user = await newUser(server);
  const owner = await newDevice(user, "Owner laptop", { "hello.md": "hi from the owner\n" });
  const vaultId = await createRemote(owner, name);
  const keyring = await Keyring.load(owner.account.api, owner.account);
  const keys = await loadVaultKeys(owner.account.api, owner.account, vaultId);
  return { user, owner, vaultId, keyring, keys };
}

async function memberDevice(name = "Member laptop") {
  return newDevice(await newUser(server), name);
}

/** A member's engine running on keys it loaded with its pin. */
async function startMemberEngine(d: Device, keys: VaultKeys) {
  await d.engine?.stop();
  if (!(await d.state.load(keys.vaultId))) {
    await d.state.save({ vaultId: keys.vaultId, serverUrl: d.account.api.baseUrl, cursor: 0, files: {}, pending: [] });
  }
  d.engine = new SyncEngine({
    vault: d.vault,
    api: d.account.api,
    account: d.account,
    state: d.state,
    deviceName: d.name,
    options: ALL_ON,
    keys,
    ...fast,
  });
  await d.engine.start();
  await d.engine.syncNow();
}

const memberKeys = async (d: Device, keyring: Keyring, vaultId: string) =>
  loadVaultKeys(d.account.api, d.account, vaultId, keyring.pinFor(vaultId));

/** The same session, with JSON answers rewritten as a hostile server would.
 * `log` records every request as "METHOD /path". */
function hostile(
  api: SyncApi,
  opts: {
    edit?: (method: string, path: string, body: unknown) => unknown;
    /** Answer a request itself instead of passing it on. */
    intercept?: (method: string, path: string) => Response | undefined;
    log?: string[];
  } = {},
): SyncApi {
  const f: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    opts.log?.push(`${method} ${path}`);
    const answer = opts.intercept?.(method, path);
    if (answer) return answer;
    const res = await fetch(input, init);
    if (!opts.edit || !res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return res;
    const body = (await res.json()) as unknown;
    const out = opts.edit(method, path, body) ?? body;
    return new Response(JSON.stringify(out), { status: res.status, headers: { "Content-Type": "application/json" } });
  };
  const out = new SyncApi(api.baseUrl, f);
  out.token = api.token;
  return out;
}

const isInviteList = (method: string, path: string) => method === "GET" && /^\/vaults\/[^/]+\/invites$/.test(path);
const writes = (log: string[]) => log.filter((l) => /^POST .*\/(membership|grants)$/.test(l));
const head = async (api: SyncApi, vaultId: string) => Math.max(...(await api.keys(vaultId)).membership.map((m) => m.version));

async function inviteCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(InviteError);
    expect(e).toBeInstanceOf(Error);
    return (e as InviteError).code;
  }
  throw new Error("expected an InviteError");
}

describe("invites", () => {
  it("owner invites, member accepts and reads at once", async () => {
    const { owner, user, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");

    expect(link).toMatch(/^tessera:\/\/invite\?server=[^&]+&id=[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$/);
    const parsed = parseInviteLink(link);
    expect(parsed.serverUrl).toBe(normalizeServerUrl(server.url));
    expect(parsed.secret.length).toBe(32);
    const stored = keyring.invites.get(parsed.inviteId)!;
    expect(stored).toMatchObject({ vaultId, role: "editor" });
    expect(stored.secret).toEqual(parsed.secret);
    expect(Math.abs(stored.expiresAt - (Date.now() + 7 * DAY))).toBeLessThan(60_000);
    // Synced, so any of the owner's devices can activate.
    const phone = await newDevice(user, "Owner phone");
    expect((await Keyring.load(phone.account.api, phone.account)).invites.get(parsed.inviteId)).toEqual(stored);

    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    expect(await acceptInvite(member.account.api, member.account, ring, link)).toEqual({
      vaultId,
      vaultName: "Team notes",
      role: "editor",
    });
    const pin = { ownerId: owner.account.userId, ownerSignPublic: owner.account.keys.signPublic };
    expect(ring.pinFor(vaultId)).toEqual(pin);
    expect(ring.pins.get(owner.account.userId)).toMatchObject({
      boxPublic: owner.account.keys.boxPublic,
      signPublic: owner.account.keys.signPublic,
      via: "invite",
    });
    expect((await Keyring.load(member.account.api, member.account)).pinFor(vaultId)).toEqual(pin);
    const listed = await owner.account.api.listInvites(vaultId);
    expect(listed.map((i) => [i.id, i.status])).toEqual([[parsed.inviteId, "accepted"]]);

    // Pending: reads with the keys from the invite, cannot write.
    const pending = await memberKeys(member, ring, vaultId);
    expect(pending.role).toBe("pending");
    expect(pending.pendingKeys).toBe(true);
    expect(canWrite(pending)).toBe(false);
    expect(pending.epochs.get(1)).toEqual(keys.epochs.get(1));
    await startMemberEngine(member, pending);
    expect(await member.adapter.read("hello.md")).toBe("hi from the owner\n");
  });

  it("activation waits for an owner device", async () => {
    const { owner, user, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    await owner.engine!.stop();

    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);
    await startMemberEngine(member, await memberKeys(member, ring, vaultId));
    expect(await member.adapter.read("hello.md")).toBe("hi from the owner\n");
    expect((await member.account.api.vaults()).find((v) => v.id === vaultId)?.status).toBe("pending");

    // Another owner device starts later and activates.
    const phone = await newDevice(user, "Owner phone");
    const phoneRing = await Keyring.load(phone.account.api, phone.account);
    const phoneKeys = await loadVaultKeys(phone.account.api, phone.account, vaultId);
    expect(await activatePending(phone.account.api, phone.account, phoneRing, phoneKeys)).toEqual({ activated: 1, warnings: [] });
    expect(phoneRing.invites.size).toBe(0);
    expect((await Keyring.load(owner.account.api, owner.account)).invites.size).toBe(0);
    expect(phoneRing.pins.get(member.account.userId)).toMatchObject({
      boxPublic: member.account.keys.boxPublic,
      signPublic: member.account.keys.signPublic,
      via: "invite",
    });
    expect(await phone.account.api.listInvites(vaultId)).toEqual([]);
    expect((await member.account.api.vaults()).find((v) => v.id === vaultId)?.status).toBe("active");
    expect(await activatePending(phone.account.api, phone.account, phoneRing, phoneKeys)).toEqual({ activated: 0, warnings: [] });

    // The member's next load is owner-signed, and an editor writes.
    const active = await memberKeys(member, ring, vaultId);
    expect(active).toMatchObject({ role: "editor", pendingKeys: false, needsRotation: false, membershipVersion: 2 });
    expect(canWrite(active)).toBe(true);
    await member.vault.create("from-member.md", "written by the member\n");
    await startMemberEngine(member, active);
    expect(member.engine!.status.errors).toEqual([]);
    await joinRemote(phone, vaultId);
    expect(await phone.adapter.read("from-member.md")).toBe("written by the member\n");
  });

  it("a server that swaps the invitee's keys is caught", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);

    const log: string[] = [];
    const swapped = hostile(owner.account.api, {
      log,
      edit: (method, path, body) => {
        if (!isInviteList(method, path)) return;
        for (const i of body as InviteSummary[]) {
          if (i.accepted) Object.assign(i.accepted, { boxPublic: b64u(randomBytes(32)), signPublic: b64u(randomBytes(32)) });
        }
      },
    });
    const result = await activatePending(swapped, owner.account, keyring, keys);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.account.api, vaultId)).toBe(1);
    expect(keyring.pins.has(member.account.userId)).toBe(false);
    // The invite and the pending member are gone, here and on every device.
    expect(keyring.invites.has(inviteId)).toBe(false);
    expect((await Keyring.load(owner.account.api, owner.account)).invites.has(inviteId)).toBe(false);
    expect(await owner.account.api.listInvites(vaultId)).toEqual([]);
    expect((await member.account.api.vaults()).some((v) => v.id === vaultId)).toBe(false);
  });

  it("accepting a used invite explains why", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader");
    const first = await memberDevice("First");
    await acceptInvite(first.account.api, first.account, await Keyring.load(first.account.api, first.account), link);

    const second = await memberDevice("Second");
    const ring = await Keyring.load(second.account.api, second.account);
    let error: unknown;
    await acceptInvite(second.account.api, second.account, ring, link).catch((e: unknown) => (error = e));
    expect(error).toBeInstanceOf(InviteError);
    expect((error as InviteError).code).toBe("used");
    expect((error as InviteError).message).toMatch(/already been used/);
    expect(ring.pinFor(vaultId)).toBeUndefined();
    expect((await Keyring.load(second.account.api, second.account)).vaults.size).toBe(0);

    // Nothing changed for the first member, who is still activated.
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [] });
    const firstKeys = await loadVaultKeys(first.account.api, first.account, vaultId, {
      ownerId: owner.account.userId,
      ownerSignPublic: owner.account.keys.signPublic,
    });
    expect(firstKeys.role).toBe("reader");
    // Once activated the server forgets the invite.
    expect(await inviteCode(() => acceptInvite(second.account.api, second.account, ring, link))).toBe("not_found");
  });

  it("maps the server's refusals to invite errors", async () => {
    const answer = (status: number, error: string) => {
      const api = new SyncApi(server.url, async () =>
        new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } }),
      );
      return api;
    };
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    const link = `tessera://invite?server=${encodeURIComponent(server.url)}&id=${"A".repeat(22)}#${b64u(randomBytes(32))}`;
    for (const [status, code] of [
      [410, "expired"],
      [404, "not_found"],
      [409, "used"],
      [409, "already_member"],
    ] as const) {
      expect(await inviteCode(() => acceptInvite(answer(status, code), member.account, ring, link))).toBe(code);
    }
  });

  it("a malformed link is refused", async () => {
    const secret = b64u(randomBytes(32));
    const id = "A".repeat(22);
    const server_ = encodeURIComponent("https://sync.example.com");
    for (const bad of [
      "",
      "https://sync.example.com/invite",
      `tessera://other?server=${server_}&id=${id}#${secret}`,
      `tessera://invite?id=${id}#${secret}`,
      `tessera://invite?server=${server_}#${secret}`,
      `tessera://invite?server=${server_}&id=short#${secret}`,
      `tessera://invite?server=${server_}&id=${id}`,
      `tessera://invite?server=${server_}&id=${id}#${b64u(randomBytes(16))}`,
      `tessera://invite?server=${server_}&id=${id}#not*base64`,
      `tessera://invite?server=${encodeURIComponent("ftp://sync.example.com")}&id=${id}#${secret}`,
      `tessera://invite?server=${encodeURIComponent("http://sync.example.com")}&id=${id}#${secret}`,
    ]) {
      expect(await inviteCode(async () => parseInviteLink(bad)), bad).toBe("bad_link");
    }
    expect(parseInviteLink(`  tessera://invite?server=${server_}&id=${id}#${secret}\n`)).toEqual({
      serverUrl: "https://sync.example.com",
      inviteId: id,
      secret: fromB64u(secret),
    });

    // Refused before anything reaches the server.
    const log: string[] = [];
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    const api = hostile(member.account.api, { log });
    expect(await inviteCode(() => acceptInvite(api, member.account, ring, "tessera://invite?id=x"))).toBe("bad_link");
    expect(log).toEqual([]);

    // A link whose secret was changed opens nothing and accepts nothing.
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const forged = link.replace(/#.*$/, `#${secret}`);
    expect(await inviteCode(() => acceptInvite(member.account.api, member.account, ring, forged))).toBe("bad_link");
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.status)).toEqual(["open"]);
    expect(ring.vaults.size).toBe(0);
    expect(ring.pins.size).toBe(0);

    // A link for another server than the one signed in to.
    const elsewhere = link.replace(/server=[^&]+/, `server=${server_}`);
    expect(await inviteCode(() => acceptInvite(member.account.api, member.account, ring, elsewhere))).toBe("bad_link");
  });

  it("a reader invite cannot be activated as editor", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    // The server tells the invitee the invite is for an editor: the payload wins.
    const lying = hostile(member.account.api, {
      edit: (method, path, body) => {
        if (method === "GET" && path.startsWith("/invites/")) Object.assign(body as object, { role: "editor" });
      },
    });
    expect((await acceptInvite(lying, member.account, ring, link)).role).toBe("reader");

    // It tells the owner too, with a later expiry: the keyring wins.
    const escalate = hostile(owner.account.api, {
      edit: (method, path, body) => {
        if (!isInviteList(method, path)) return;
        for (const i of body as InviteSummary[]) Object.assign(i, { role: "editor", expiresAt: Date.now() + 365 * DAY });
      },
    });
    expect(await activatePending(escalate, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [] });
    const chain = (await owner.account.api.keys(vaultId)).membership;
    expect(chain.find((m) => m.version === 2)?.record).toMatchObject({ op: "add", role: "reader", userId: member.account.userId });
    const active = await memberKeys(member, ring, vaultId);
    expect(active.role).toBe("reader");
    expect(canWrite(active)).toBe(false);
  });

  it("an expired keyring invite is not activated", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    // The server still holds it as valid; the owner's keyring says it expired.
    keyring.invites.set(inviteId, { ...keyring.invites.get(inviteId)!, expiresAt: Date.now() - 1000 });
    await keyring.save();

    const log: string[] = [];
    const fresh = await Keyring.load(owner.account.api, owner.account);
    const result = await activatePending(hostile(owner.account.api, { log }), owner.account, fresh, keys);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.account.api, vaultId)).toBe(1);
    expect(fresh.invites.has(inviteId)).toBe(false);
    expect(await owner.account.api.listInvites(vaultId)).toEqual([]);
  });

  it("the vault name comes from the invite", async () => {
    // The server's (unsigned) name is another one.
    const { owner, vaultId, keyring, keys } = await ownerVault("Old name");
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    const lying = hostile(member.account.api, {
      edit: (method, path, body) => {
        if (method === "GET" && path === "/vaults") for (const v of body as { encName: string }[]) v.encName = b64u(randomBytes(40));
      },
    });
    expect(await acceptInvite(lying, member.account, ring, link)).toEqual({ vaultId, vaultName: "Team notes", role: "editor" });
  });

  it("a server cannot substitute the invite payload", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    // Another vault and invite whose payload the server holds.
    const other = await ownerVault("Other");
    const otherLink = await createInvite(other.owner.account.api, other.owner.account, other.keyring, other.keys, "Other", "editor");
    const otherInfo = await other.owner.account.api.getInvite(parseInviteLink(otherLink).inviteId);

    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    for (const swap of [{ sealedKeys: otherInfo.sealedKeys }, { vaultId: other.vaultId }, otherInfo]) {
      const lying = hostile(member.account.api, {
        edit: (method, path, body) => {
          if (method === "GET" && path.startsWith("/invites/")) Object.assign(body as object, swap);
        },
      });
      expect(await inviteCode(() => acceptInvite(lying, member.account, ring, link))).toBe("bad_link");
    }
    expect(ring.vaults.size).toBe(0);
    expect(ring.pins.size).toBe(0);
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.status)).toEqual(["open"]);
    expect((await other.owner.account.api.listInvites(other.vaultId)).map((i) => i.status)).toEqual(["open"]);
  });

  it("a changed owner key refuses the invite", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    ring.pin(owner.account.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) }, "chain");

    await expect(acceptInvite(member.account.api, member.account, ring, link)).rejects.toBeInstanceOf(KeyChangedError);
    expect(ring.pinFor(vaultId)).toBeUndefined();

    // A device that already trusts another owner for this vault refuses too.
    const other = await memberDevice("Other member");
    const otherRing = await Keyring.load(other.account.api, other.account);
    const elsewhere = { ownerId: "someone-else", ownerSignPublic: randomBytes(32) };
    otherRing.vaults.set(vaultId, elsewhere);
    await expect(acceptInvite(other.account.api, other.account, otherRing, link)).rejects.toBeInstanceOf(KeyChangedError);
    expect(otherRing.pinFor(vaultId)).toEqual(elsewhere);
    expect(otherRing.pins.size).toBe(0);
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.status)).toEqual(["open"]);
  });

  it("an old acceptance cannot be replayed", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const first = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader");
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), first);
    const accepted = (await owner.account.api.listInvites(vaultId))[0]!;
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [] });

    // The server replays the first acceptance, under its own id and under a
    // new invite's id (as an editor this time).
    const second = parseInviteLink(await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor"));
    const fresh = await loadVaultKeys(owner.account.api, owner.account, vaultId);
    const log: string[] = [];
    const replay = hostile(owner.account.api, {
      log,
      edit: (method, path, body) => {
        if (!isInviteList(method, path)) return;
        return [accepted, ...(body as InviteSummary[]).map((i) => ({ ...i, status: "accepted", accepted: accepted.accepted }))];
      },
    });
    const result = await activatePending(replay, owner.account, keyring, fresh);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.account.api, vaultId)).toBe(2);
    expect(keyring.invites.has(second.inviteId)).toBe(false);
  });

  it("activates several invites in one pass and retries a stale chain once", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const join = async (role: "editor" | "reader") => {
      const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", role);
      const m = await memberDevice();
      const ring = await Keyring.load(m.account.api, m.account);
      await acceptInvite(m.account.api, m.account, ring, link);
      return { m, ring };
    };
    const a = await join("editor");
    const b = await join("reader");
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 2, warnings: [] });
    expect(await head(owner.account.api, vaultId)).toBe(3);

    // `keys` still says head 1: the append is stale, reloaded and retried.
    const c = await join("editor");
    expect(await activatePending(owner.account.api, owner.account, await Keyring.load(owner.account.api, owner.account), keys)).toEqual({
      activated: 1,
      warnings: [],
    });
    expect(await head(owner.account.api, vaultId)).toBe(4);
    for (const [x, role] of [
      [a, "editor"],
      [b, "reader"],
      [c, "editor"],
    ] as const) {
      const k = await memberKeys(x.m, x.ring, vaultId);
      expect(k).toMatchObject({ role, pendingKeys: false });
      expect(canWrite(k)).toBe(role === "editor");
    }
  });

  it("only an owner with usable keys invites", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);
    await activatePending(owner.account.api, owner.account, keyring, keys);
    const editor = await memberKeys(member, ring, vaultId);

    const before = (await owner.account.api.listInvites(vaultId)).length;
    const refuse = (api: SyncApi, account: SyncAccount, k: Keyring, v: VaultKeys, days?: number) =>
      expect(createInvite(api, account, k, v, "Team notes", "editor", days)).rejects.toThrow(Error);
    await refuse(member.account.api, member.account, ring, editor);
    await refuse(owner.account.api, owner.account, keyring, { ...keys, needsRotation: true });
    await refuse(owner.account.api, owner.account, keyring, { ...keys, pendingKeys: true });
    await refuse(owner.account.api, owner.account, keyring, keys, 31);
    await refuse(owner.account.api, owner.account, keyring, keys, 0);
    expect(keyring.invites.size).toBe(0);
    expect(ring.invites.size).toBe(0);
    expect(await owner.account.api.listInvites(vaultId)).toHaveLength(before);

    // A member never activates, whatever the server lists.
    const res = await activatePending(member.account.api, member.account, ring, editor);
    expect(res).toEqual({ activated: 0, warnings: [] });
    // Thirty days is the longest.
    const long = parseInviteLink(await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader", 30));
    expect(keyring.invites.get(long.inviteId)!.expiresAt).toBeGreaterThan(Date.now() + 29 * DAY);
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const self = (a: SyncAccount) => ({ ownerId: a.userId, ownerSignPublic: a.keys.signPublic });

/** An invite the attacker made up for `vaultId`, naming itself as owner. */
async function forgedInvite(attacker: SyncAccount, vaultId: string) {
  await sodiumReady();
  const inviteId = randomId();
  const secret = randomBytes(32);
  const payload = canonicalJson({
    epochs: { "1": b64u(randomBytes(32)) },
    ownerBoxPublic: b64u(attacker.keys.boxPublic),
    ownerId: attacker.userId,
    ownerSignPublic: b64u(attacker.keys.signPublic),
    role: "editor",
    vaultId,
    vaultName: "Shared",
  });
  const key = sodium.crypto_generichash(32, new TextEncoder().encode("tessera-invite-key-v1"), secret);
  const sealedKeys = b64u(encrypt(key, new TextEncoder().encode(payload), `${vaultId}|invite|${inviteId}`));
  return {
    inviteId,
    link: `tessera://invite?server=${encodeURIComponent(server.url)}&id=${inviteId}#${b64u(secret)}`,
    info: { vaultId, role: "editor", expiresAt: Date.now() + DAY, sealedKeys },
  };
}

/** A server that serves a forged invite, pretends to accept it and, with
 * `hide`, leaves that vault out of the caller's vault list. */
function servingForged(api: SyncApi, forged: Awaited<ReturnType<typeof forgedInvite>>, log: string[], hide?: string) {
  return hostile(api, {
    log,
    intercept: (method, path) => {
      if (method === "GET" && path === `/invites/${forged.inviteId}`) return json(forged.info);
      if (method === "POST" && path === `/invites/${forged.inviteId}/accept`) return new Response(null, { status: 204 });
      return undefined;
    },
    edit: (method, path, body) => {
      if (hide && method === "GET" && path === "/vaults") return (body as { id: string }[]).filter((v) => v.id !== hide);
    },
  });
}

describe("own vaults and interrupted activations", () => {
  it("an invite naming one of your own vaults is refused and changes nothing", async () => {
    const user = await newUser(server);
    const victim = await newDevice(user, "Victim", { "secret.md": "victim secret\n" });
    // One vault from before keyrings had own-vault entries, one pinned on creation.
    const legacy = await createRemote(victim, "Old");
    await victim.engine!.stop();
    const ring = await Keyring.load(victim.account.api, victim.account);
    const other = await newDevice(user, "Victim phone", { "more.md": "more\n" });
    const { engine, vaultId: pinned } = await connectNewVault({
      vault: other.vault,
      api: other.account.api,
      account: other.account,
      state: other.state,
      deviceName: other.name,
      options: ALL_ON,
      name: "Mine",
      keyring: ring,
      ...fast,
    });
    other.engine = engine;
    const attacker = (await newDevice(await newUser(server), "Attacker")).account;
    const before = (await victim.account.api.getKeyring()).version;

    // The server's own list names the vault: already a member.
    const log: string[] = [];
    const first = await forgedInvite(attacker, legacy);
    const fresh = await Keyring.load(victim.account.api, victim.account);
    const r1 = await acceptInvite(servingForged(victim.account.api, first, log), victim.account, fresh, first.link).catch((e: unknown) => e);
    expect(r1).toBeInstanceOf(InviteError);
    expect((r1 as InviteError).code).toBe("already_member");

    // A server that hides the vault still meets the keyring's own-vault entry.
    const second = await forgedInvite(attacker, pinned);
    const r2 = await acceptInvite(servingForged(victim.account.api, second, log, pinned), victim.account, fresh, second.link).catch(
      (e: unknown) => e,
    );
    expect(r2).toBeInstanceOf(KeyChangedError);

    expect(log.filter((l) => !l.startsWith("GET"))).toEqual([]);
    expect(fresh.pinFor(legacy)).toBeUndefined();
    expect(fresh.pinFor(pinned)).toEqual(self(victim.account));
    expect(fresh.pins.has(attacker.userId)).toBe(false);
    const after = await Keyring.load(victim.account.api, victim.account);
    expect(after.pinFor(pinned)).toEqual(self(victim.account));
    expect([after.vaults.size, after.pins.size]).toEqual([1, 0]);
    // At most the refresh before checking; no entry was changed.
    expect((await victim.account.api.getKeyring()).version).toBeLessThanOrEqual(before + 2);
    // The own vault still loads with its pin.
    expect((await loadVaultKeys(victim.account.api, victim.account, pinned, after.pinFor(pinned))).role).toBe("owner");
  });

  it("connecting with a keyring pins the vault's owner", async () => {
    // A vault made without a keyring gets its entry when another device connects.
    const { owner, user, vaultId, keyring, keys } = await ownerVault();
    expect(keyring.pinFor(vaultId)).toBeUndefined();
    const phone = await newDevice(user, "Owner phone");
    const phoneRing = await Keyring.load(phone.account.api, phone.account);
    phone.engine = await connectExistingVault({
      vault: phone.vault,
      api: phone.account.api,
      account: phone.account,
      state: phone.state,
      deviceName: phone.name,
      options: ALL_ON,
      vaultId,
      keyring: phoneRing,
      ...fast,
    });
    expect(phoneRing.pinFor(vaultId)).toEqual(self(owner.account));
    expect((await Keyring.load(owner.account.api, owner.account)).pinFor(vaultId)).toEqual(self(owner.account));

    // A member's second device connects with the pin from the invite, which stays.
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const memberUser = await newUser(server);
    const member = await newDevice(memberUser, "Member laptop");
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);
    await activatePending(owner.account.api, owner.account, await Keyring.load(owner.account.api, owner.account), keys);
    const tablet = await newDevice(memberUser, "Member tablet");
    const tabletRing = await Keyring.load(tablet.account.api, tablet.account);
    const opts = {
      vault: tablet.vault,
      api: tablet.account.api,
      account: tablet.account,
      state: new MemorySyncState(),
      deviceName: tablet.name,
      options: ALL_ON,
      vaultId,
      ...fast,
    };
    // Without a keyring the member's vault does not load: no owner is pinned.
    await expect(connectExistingVault(opts)).rejects.toThrow();
    tablet.engine = await connectExistingVault({ ...opts, keyring: tabletRing });
    await tablet.engine.syncNow();
    expect(await tablet.adapter.read("hello.md")).toBe("hi from the owner\n");
    expect(tabletRing.pinFor(vaultId)).toEqual(self(owner.account));
  });

  it("a failed grant is completed on the next pass", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);

    const flaky = hostile(owner.account.api, {
      intercept: (method, path) => (method === "POST" && path.endsWith("/grants") ? json({ error: "internal" }, 500) : undefined),
    });
    await expect(activatePending(flaky, owner.account, keyring, keys)).rejects.toBeInstanceOf(SyncApiError);
    // The `add` went through and the server forgot the invite.
    expect(await head(owner.account.api, vaultId)).toBe(2);
    expect(await owner.account.api.listInvites(vaultId)).toEqual([]);
    expect((await memberKeys(member, ring, vaultId)).pendingKeys).toBe(true);

    // Any owner device finishes it from the keyring.
    const later = await Keyring.load(owner.account.api, owner.account);
    expect(later.invites.get(inviteId)?.accepted?.userId).toBe(member.account.userId);
    const fresh = await loadVaultKeys(owner.account.api, owner.account, vaultId);
    expect(await activatePending(owner.account.api, owner.account, later, fresh)).toEqual({ activated: 1, warnings: [] });
    expect(later.invites.has(inviteId)).toBe(false);
    expect(await head(owner.account.api, vaultId)).toBe(2);
    const done = await memberKeys(member, ring, vaultId);
    expect(done).toMatchObject({ role: "editor", pendingKeys: false });
    expect(canWrite(done)).toBe(true);
  });

  it("an invitee whose pinned keys changed is skipped with a warning", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    const earlier = { boxPublic: randomBytes(32), signPublic: randomBytes(32) };
    keyring.pin(member.account.userId, earlier, "safety-code");
    await keyring.save();

    const log: string[] = [];
    const result = await activatePending(hostile(owner.account.api, { log }), owner.account, keyring, keys);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.account.api, vaultId)).toBe(1);
    expect(keyring.invites.has(inviteId)).toBe(true);
    expect(keyring.pins.get(member.account.userId)).toMatchObject(earlier);
  });

  it("expired keyring invites are pruned", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const open = parseInviteLink(await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor"));
    const live = parseInviteLink(await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader"));
    keyring.invites.set(open.inviteId, { ...keyring.invites.get(open.inviteId)!, expiresAt: Date.now() - 1000 });
    await keyring.save();

    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 0, warnings: [] });
    expect([...keyring.invites.keys()]).toEqual([live.inviteId]);
    expect([...(await Keyring.load(owner.account.api, owner.account)).invites.keys()]).toEqual([live.inviteId]);
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.id)).toEqual([live.inviteId]);
  });

  it("another device's owner for the vault refuses the invite", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const memberUser = await newUser(server);
    const laptop = await newDevice(memberUser, "Member laptop");
    const phone = await newDevice(memberUser, "Member phone");
    const ring = await Keyring.load(laptop.account.api, laptop.account);
    const phoneRing = await Keyring.load(phone.account.api, phone.account);
    const elsewhere = { ownerId: "someone-else", ownerSignPublic: randomBytes(32) };
    phoneRing.vaults.set(vaultId, elsewhere);
    await phoneRing.save();

    await expect(acceptInvite(laptop.account.api, laptop.account, ring, link)).rejects.toBeInstanceOf(KeyChangedError);
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.status)).toEqual(["open"]);
    expect((await Keyring.load(laptop.account.api, laptop.account)).pinFor(vaultId)).toEqual(elsewhere);
  });
});
