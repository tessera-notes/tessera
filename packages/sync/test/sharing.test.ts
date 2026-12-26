import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import sodium from "libsodium-wrappers-sumo";
import { DatabaseSync } from "node:sqlite";
import { join as join_ } from "node:path";
import {
  b64u,
  canonicalJson,
  decrypt,
  encrypt,
  equalBytes,
  fromB64u,
  openSealed,
  randomBytes,
  randomId,
  sodiumReady,
} from "../src/crypto";
import { connectExistingVault, connectNewVault, SyncEngine } from "../src/engine";
import { ChainForkError, loadEngineKeys, ownerDuties } from "../src/engine-sharing";
import { KeyChangedError, Keyring, type KeyNotice } from "../src/keyring";
import type { InviteSummary, VaultSummary } from "../src/protocol";
import { normalizeServerUrl } from "../src/server-url";
import {
  acceptInvite,
  activatePending,
  changeRole,
  createInvite,
  InviteAlreadyJoinedError,
  InviteError,
  parseInviteLink,
  previewInvite,
  removeMember,
  revokeInvite,
  rotateEpoch,
  transferOwnership,
  verifyListedVaults,
} from "../src/sharing";
import { canWrite, createRemoteVault, loadVaultKeys, TrustError, type VaultKeys } from "../src/vault-keys";
import { MemorySecretStore } from "./helpers/memory-secrets";
import { ALL_ON, createRemote, device, fast, joinRemote, newUser, type Device } from "./helpers/devices";
import { MemorySyncState } from "../src/state";
import {
  addMember,
  headRecord,
  memberOf,
  newUser as sharingUser,
  nextRecord,
  rekeyRecord,
  tamperedApi,
} from "./helpers/sharing";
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

/** Pin other keys for `userId`, as another device of the owner did
 * earlier: no history, unlike a confirmed replacement. */
function pinOther(ring: Keyring, userId: string, keys: { boxPublic: Uint8Array; signPublic: Uint8Array }) {
  ring.pins.set(userId, { boxPublic: keys.boxPublic, signPublic: keys.signPublic, via: "safety-code", at: Date.now() });
}

/** A device's public keys. */
const ownerPublic = (d: Device) => ({ boxPublic: d.account.keys.boxPublic, signPublic: d.account.keys.signPublic });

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

/** The same session, running `before` ahead of each request; a response it
 * returns answers the request instead. */
function hooked(api: SyncApi, before: (method: string, path: string) => Promise<Response | undefined>): SyncApi {
  const f: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    return (await before(init?.method ?? "GET", path)) ?? fetch(input, init);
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
    expect(await activatePending(phone.account.api, phone.account, phoneRing, phoneKeys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    expect(phoneRing.invites.size).toBe(0);
    expect((await Keyring.load(owner.account.api, owner.account)).invites.size).toBe(0);
    expect(phoneRing.pins.get(member.account.userId)).toMatchObject({
      boxPublic: member.account.keys.boxPublic,
      signPublic: member.account.keys.signPublic,
      via: "invite",
    });
    expect(await phone.account.api.listInvites(vaultId)).toEqual([]);
    expect((await member.account.api.vaults()).find((v) => v.id === vaultId)?.status).toBe("active");
    expect(await activatePending(phone.account.api, phone.account, phoneRing, phoneKeys)).toEqual({ activated: 0, warnings: [], keyChanges: [] });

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

  it("a member activated while its keys load is not refused", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);

    // The owner's device activates the member between the member's read of
    // the keys (still pending) and of its vault list (already active).
    let activated = false;
    const racing = hooked(member.account.api, async (method, path) => {
      if (method === "GET" && path === "/vaults" && !activated) {
        activated = true;
        const fresh = await loadVaultKeys(owner.account.api, owner.account, vaultId);
        expect((await activatePending(owner.account.api, owner.account, keyring, fresh)).activated).toBe(1);
      }
      return undefined;
    });
    const loaded = await loadVaultKeys(racing, member.account, vaultId, ring.pinFor(vaultId));
    expect(activated).toBe(true);
    expect(loaded).toMatchObject({ role: "editor", pendingKeys: false, needsRotation: false, membershipVersion: 2 });
    expect(canWrite(loaded)).toBe(true);
  });

  it("a member activated while another owner device rotates still gets the newest key", async () => {
    const { owner, user, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    await owner.engine!.stop();
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);

    // The phone rotates after the laptop loaded its keys, just before its `add`.
    const phone = await newDevice(user, "Owner phone");
    let rotated = false;
    const racing = hooked(owner.account.api, async (method, path) => {
      if (method === "POST" && path === `/vaults/${vaultId}/membership` && !rotated) {
        rotated = true;
        const phoneRing = await Keyring.load(phone.account.api, phone.account);
        const phoneKeys = await loadVaultKeys(phone.account.api, phone.account, vaultId, phoneRing.pinFor(vaultId));
        await rotateEpoch(phone.account.api, phone.account, phoneRing, phoneKeys, []);
      }
      return undefined;
    });
    const fresh = await loadVaultKeys(owner.account.api, owner.account, vaultId, keyring.pinFor(vaultId));
    expect((await activatePending(racing, owner.account, await Keyring.load(owner.account.api, owner.account), fresh)).activated).toBe(1);
    expect(rotated).toBe(true);

    const newest = await loadVaultKeys(owner.account.api, owner.account, vaultId, keyring.pinFor(vaultId));
    expect(newest.currentEpoch).toBe(2);
    const active = await memberKeys(member, ring, vaultId);
    expect(active).toMatchObject({ role: "editor", pendingKeys: false, needsRotation: false, currentEpoch: 2 });
    expect(equalBytes(active.epochs.get(2)!, newest.epochs.get(2)!)).toBe(true);
    expect(canWrite(active)).toBe(true);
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
    expect(result.keyChanges).toEqual([]);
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
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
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
    expect(await activatePending(escalate, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    const chain = (await owner.account.api.keys(vaultId)).membership;
    expect(chain.find((m) => m.version === 2)?.record).toMatchObject({ op: "add", role: "reader", userId: member.account.userId });
    const active = await memberKeys(member, ring, vaultId);
    expect(active.role).toBe("reader");
    expect(canWrite(active)).toBe(false);
  });

  it("an accepted invite whose keyring expiry passed within a week is still activated", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    // Accepted in time, but the owner's devices were offline until after the expiry.
    keyring.invites.set(inviteId, { ...keyring.invites.get(inviteId)!, expiresAt: Date.now() - 6 * DAY });
    await keyring.save();

    const fresh = await Keyring.load(owner.account.api, owner.account);
    expect(await activatePending(owner.account.api, owner.account, fresh, keys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    expect(fresh.invites.has(inviteId)).toBe(false);
    expect((await member.account.api.vaults()).find((v) => v.id === vaultId)?.status).toBe("active");
  });

  it("an accepted invite a week past its keyring expiry is withdrawn, not activated", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    // The server still holds it as valid; the owner's keyring says it expired.
    keyring.invites.set(inviteId, { ...keyring.invites.get(inviteId)!, expiresAt: Date.now() - 7 * DAY - 60_000 });
    await keyring.save();

    const log: string[] = [];
    const fresh = await Keyring.load(owner.account.api, owner.account);
    const result = await activatePending(hostile(owner.account.api, { log }), owner.account, fresh, keys);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.keyChanges).toEqual([]);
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

  it("previewing an invite reads it and changes nothing", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "reader");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    const version = (await member.account.api.getKeyring()).version;
    const log: string[] = [];
    const preview = await previewInvite(hostile(member.account.api, { log }), member.account, ring, link);
    expect(preview).toEqual({
      vaultId,
      vaultName: "Team notes",
      role: "reader",
      ownerId: owner.account.userId,
      ownerBoxPublic: owner.account.keys.boxPublic,
      ownerSignPublic: owner.account.keys.signPublic,
    });
    // Only reads: nothing posted, the keyring neither changed nor saved.
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((l) => !l.startsWith("GET "))).toEqual([]);
    expect(ring.pins.size).toBe(0);
    expect(ring.vaults.size).toBe(0);
    expect(ring.loadedVersion).toBe(version);
    expect((await member.account.api.getKeyring()).version).toBe(version);
    expect((await owner.account.api.listInvites(vaultId)).map((i) => i.status)).toEqual(["open"]);

    // A pinned owner with other keys is refused at the preview already.
    ring.pin(owner.account.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) }, "chain");
    const refused = previewInvite(member.account.api, member.account, ring, link);
    await expect(refused).rejects.toBeInstanceOf(KeyChangedError);
    // It carries the invite's owner keys, for their safety code, and its
    // vault, so that a confirmed change can move the vault's pin too.
    await expect(refused).rejects.toMatchObject({ userId: owner.account.userId, keys: ownerPublic(owner), vaultId });
    // The link still works for an untouched keyring.
    const fresh = await Keyring.load(member.account.api, member.account);
    expect((await acceptInvite(member.account.api, member.account, fresh, link)).vaultId).toBe(vaultId);
    // And once accepted, a preview says so.
    expect(await inviteCode(() => previewInvite(member.account.api, member.account, fresh, link))).toBe("used");
  });

  it("a changed owner key refuses the invite", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    ring.pin(owner.account.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) }, "chain");

    const refused = acceptInvite(member.account.api, member.account, ring, link);
    await expect(refused).rejects.toBeInstanceOf(KeyChangedError);
    await expect(refused).rejects.toMatchObject({ userId: owner.account.userId, keys: ownerPublic(owner), vaultId });
    expect(ring.pinFor(vaultId)).toBeUndefined();

    // A device that already trusts another owner for this vault refuses too.
    const other = await memberDevice("Other member");
    const otherRing = await Keyring.load(other.account.api, other.account);
    const elsewhere = { ownerId: "someone-else", ownerSignPublic: randomBytes(32) };
    otherRing.vaults.set(vaultId, elsewhere);
    await expect(acceptInvite(other.account.api, other.account, otherRing, link)).rejects.toMatchObject({
      name: "KeyChangedError",
      userId: owner.account.userId,
      vaultId,
    });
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
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });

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
    expect(result.keyChanges).toEqual([]);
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
    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 2, warnings: [], keyChanges: [] });
    expect(await head(owner.account.api, vaultId)).toBe(3);

    // `keys` still says head 1: the append is stale, reloaded and retried.
    const c = await join("editor");
    expect(await activatePending(owner.account.api, owner.account, await Keyring.load(owner.account.api, owner.account), keys)).toEqual({
      activated: 1,
      warnings: [],
      keyChanges: [],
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
    expect(res).toEqual({ activated: 0, warnings: [], keyChanges: [] });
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

  it("listing pins own vaults that verify without a pin", async () => {
    const { owner, user, vaultId } = await ownerVault();
    const phone = await newDevice(user, "Owner phone");
    const ring = await Keyring.load(phone.account.api, phone.account);
    expect(ring.pinFor(vaultId)).toBeUndefined();
    // Someone else's vault, listed by the server as this account's own.
    const stranger = await ownerVault("Not yours");
    const lying = hostile(phone.account.api, {
      edit: (method, path, body) =>
        method === "GET" && path === "/vaults"
          ? [...(body as VaultSummary[]), { id: stranger.vaultId, encName: "", role: "owner", status: "active", headSeq: 0 }]
          : undefined,
    });

    const listed = await verifyListedVaults(lying, phone.account, ring);
    expect(listed.map((v) => [v.summary.id, v.keys?.role ?? null])).toEqual([
      [vaultId, "owner"],
      [stranger.vaultId, null],
    ]);
    expect(ring.pinFor(vaultId)).toEqual(self(owner.account));
    expect(ring.pinFor(stranger.vaultId)).toBeUndefined();
    const saved = await Keyring.load(owner.account.api, owner.account);
    expect(saved.pinFor(vaultId)).toEqual(self(owner.account));
    expect(saved.vaults.size).toBe(1);

    // Listed again: nothing new to pin, so nothing is written.
    const version = (await phone.account.api.getKeyring()).version;
    await verifyListedVaults(phone.account.api, phone.account, ring);
    expect((await phone.account.api.getKeyring()).version).toBe(version);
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

  it("invites carry the next-key commitment into the add record", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const genesis = (await owner.account.api.keys(vaultId)).membership.find((m) => m.version === 1)!.record;
    expect(owner.account.nextSignHash).toBeTruthy();
    expect(genesis.nextSignHash).toBe(owner.account.nextSignHash);

    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const { inviteId } = parseInviteLink(link);
    const member = await memberDevice();
    expect(member.account.nextSignHash).toBeTruthy();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    const [listed] = await owner.account.api.listInvites(vaultId);
    expect(listed!.accepted!.nextSignHash).toBe(member.account.nextSignHash);
    const acceptanceSignature = listed!.accepted!.acceptanceSignature;
    expect(acceptanceSignature).toBeTruthy();

    // Stopped before its `add`: the recorded keys keep the commitment.
    const flaky = hostile(owner.account.api, {
      intercept: (method, path) => (method === "POST" && path.endsWith("/membership") ? json({ error: "internal" }, 500) : undefined),
    });
    await expect(activatePending(flaky, owner.account, keyring, keys)).rejects.toBeInstanceOf(SyncApiError);
    const later = await Keyring.load(owner.account.api, owner.account);
    expect(later.invites.get(inviteId)?.accepted?.nextSignHash).toBe(member.account.nextSignHash);
    expect(later.invites.get(inviteId)?.accepted?.acceptanceSignature).toBe(acceptanceSignature);

    expect(await activatePending(owner.account.api, owner.account, later, keys)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    const add = (await owner.account.api.keys(vaultId)).membership.find((m) => m.version === 2)!.record;
    expect(add).toMatchObject({ op: "add", userId: member.account.userId, nextSignHash: member.account.nextSignHash });
    // With the invitee's own signed acceptance, which every verifier checks.
    expect(add.acceptance).toEqual({
      record: {
        vaultId,
        userId: member.account.userId,
        inviteId,
        boxPublic: b64u(member.account.keys.boxPublic),
        signPublic: b64u(member.account.keys.signPublic),
        nextSignHash: member.account.nextSignHash,
      },
      signature: acceptanceSignature,
    });
    expect((await memberKeys(member, await Keyring.load(member.account.api, member.account), vaultId)).role).toBe("editor");
  });

  it("a session saved before next keys sends the account's commitment only once it verified it", async () => {
    /** The same session, as a client from before next keys saved it. */
    const oldSession = async (d: Device) => {
      const secrets = new MemorySecretStore();
      await d.account.save(secrets);
      const saved = JSON.parse(secrets.values.get("tessera-sync-account")!) as Record<string, unknown>;
      delete saved.nextSignHash;
      delete saved.previousKeys;
      secrets.values.set("tessera-sync-account", JSON.stringify(saved));
      const restored = (await SyncAccount.restore(new SyncApi(server.url), secrets))!;
      expect(restored.nextSignHash).toBeNull();
      return restored;
    };
    const owner = await memberDevice("Owner laptop");
    const old = await oldSession(owner);
    // The commitment the server reports is never taken without the
    // password, and the server wants the registered one: refused.
    await expect(createRemoteVault(old.api, old, "Old session")).rejects.toMatchObject({ status: 400 });
    expect(old.nextSignHash).toBeNull();
    await old.commitNextKey("engine test password");
    expect(old.nextSignHash).toBe(owner.account.nextSignHash);
    const { vaultId, keys } = await createRemoteVault(old.api, old, "Old session");
    const genesis = (await old.api.keys(vaultId)).membership.find((m) => m.version === 1)!.record;
    expect(genesis.nextSignHash).toBe(owner.account.nextSignHash);

    const keyring = await Keyring.load(owner.account.api, owner.account);
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Old session", "editor");
    const member = await memberDevice();
    const oldMember = await oldSession(member);
    await oldMember.commitNextKey("engine test password");
    await acceptInvite(oldMember.api, oldMember, await Keyring.load(oldMember.api, oldMember), link);
    const [listed] = await owner.account.api.listInvites(vaultId);
    expect(listed!.accepted!.nextSignHash).toBe(member.account.nextSignHash);
    expect((await activatePending(owner.account.api, owner.account, keyring, keys)).activated).toBe(1);
  });

  it("a server that swaps the invitee's next-key commitment is caught", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    const log: string[] = [];
    const swapped = hostile(owner.account.api, {
      log,
      edit: (method, path, body) => {
        if (!isInviteList(method, path)) return;
        for (const i of body as InviteSummary[]) if (i.accepted) i.accepted.nextSignHash = b64u(randomBytes(32));
      },
    });
    const result = await activatePending(swapped, owner.account, keyring, keys);
    expect(result.activated).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/do not match the invite/);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.account.api, vaultId)).toBe(1);
  });

  it("a server that swaps the invitee's acceptance signature is caught", async () => {
    const { owner, vaultId, keys } = await ownerVault();
    for (const swap of [b64u(randomBytes(64)), ""]) {
      const keyring = await Keyring.load(owner.account.api, owner.account);
      const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
      const member = await memberDevice();
      await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
      const log: string[] = [];
      const swapped = hostile(owner.account.api, {
        log,
        edit: (method, path, body) => {
          if (!isInviteList(method, path)) return;
          for (const i of body as InviteSummary[]) if (i.accepted) i.accepted.acceptanceSignature = swap;
        },
      });
      const result = await activatePending(swapped, owner.account, keyring, keys);
      expect(result.activated).toBe(0);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatch(/do not match the invite/);
      expect(writes(log)).toEqual([]);
      expect(await head(owner.account.api, vaultId)).toBe(1);
    }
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
    expect(await activatePending(owner.account.api, owner.account, later, fresh)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    expect(later.invites.has(inviteId)).toBe(false);
    expect(await head(owner.account.api, vaultId)).toBe(2);
    const done = await memberKeys(member, ring, vaultId);
    expect(done).toMatchObject({ role: "editor", pendingKeys: false });
    expect(canWrite(done)).toBe(true);
  });

  it("an added member waiting for its grant reads with the keys it holds", async () => {
    const { owner, vaultId, keyring, keys } = await ownerVault();
    const link = await createInvite(owner.account.api, owner.account, keyring, keys, "Team notes", "editor");
    const member = await memberDevice();
    const ring = await Keyring.load(member.account.api, member.account);
    await acceptInvite(member.account.api, member.account, ring, link);
    // A new epoch while the member waits: sealed to members only.
    const rotated = await rotateEpoch(owner.account.api, owner.account, keyring, keys, []);
    expect(rotated.currentEpoch).toBe(2);

    // Added, with the grant not made yet (it failed, or comes next).
    const flaky = hostile(owner.account.api, {
      intercept: (method, path) => (method === "POST" && path.endsWith("/grants") ? json({ error: "internal" }, 500) : undefined),
    });
    await expect(activatePending(flaky, owner.account, keyring, rotated)).rejects.toBeInstanceOf(SyncApiError);
    expect(await head(owner.account.api, vaultId)).toBe(2);

    // Only the keys the invite carried, for reading.
    const waiting = await memberKeys(member, ring, vaultId);
    expect(waiting).toMatchObject({ role: "editor", pendingKeys: true, currentEpoch: 1 });
    expect([...waiting.epochs.keys()]).toEqual([1]);
    expect(canWrite(waiting)).toBe(false);

    const later = await Keyring.load(owner.account.api, owner.account);
    const fresh = await loadVaultKeys(owner.account.api, owner.account, vaultId, later.pinFor(vaultId));
    expect(await activatePending(owner.account.api, owner.account, later, fresh)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    const done = await memberKeys(member, ring, vaultId);
    expect(done).toMatchObject({ role: "editor", pendingKeys: false, currentEpoch: 2 });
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
    expect(result.keyChanges).toEqual([
      { userId: member.account.userId, email: member.account.email, boxPublic: member.account.keys.boxPublic, signPublic: member.account.keys.signPublic },
    ]);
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

    expect(await activatePending(owner.account.api, owner.account, keyring, keys)).toEqual({ activated: 0, warnings: [], keyChanges: [] });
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

/** Add a member through the real flows: invite, accept, activate. */
async function join(owner: Device, ownerRing: Keyring, vaultId: string, role: "editor" | "reader", name: string) {
  const keys = await memberKeys(owner, ownerRing, vaultId);
  const link = await createInvite(owner.account.api, owner.account, ownerRing, keys, "Team notes", role);
  const d = await memberDevice(name);
  const ring = await Keyring.load(d.account.api, d.account);
  await acceptInvite(d.account.api, d.account, ring, link);
  const fresh = await memberKeys(owner, ownerRing, vaultId);
  expect(await activatePending(owner.account.api, owner.account, ownerRing, fresh)).toEqual({ activated: 1, warnings: [], keyChanges: [] });
  return { d, ring, userId: d.account.userId };
}

/** An owner with an editor (Alice) and a reader (Bob). */
async function team() {
  const o = await ownerVault();
  const alice = await join(o.owner, o.keyring, o.vaultId, "editor", "Alice");
  const bob = await join(o.owner, o.keyring, o.vaultId, "reader", "Bob");
  return { ...o, alice, bob, ownerKeys: () => memberKeys(o.owner, o.keyring, o.vaultId) };
}

const notGets = (log: string[]) => log.filter((l) => !l.startsWith("GET"));
const epochRecords = async (api: SyncApi, vaultId: string) =>
  [...(await api.keys(vaultId)).epochs].sort((a, b) => a.epoch - b.epoch).map((e) => e.record);
const sorted = (ids: string[]) => [...ids].sort();
const memberKeysOf = (a: SyncAccount) => ({ boxPublic: a.keys.boxPublic, signPublic: a.keys.signPublic });

/** Every envelope the server stores for a vault, read from its database: what
 * a server colluding with a removed member could hand out. */
function storedEnvelopes(vaultId: string): { epoch: number; userId: string; sealed: string }[] {
  const db = new DatabaseSync(join_(server.dataDir, "tessera.db"), { readOnly: true });
  try {
    return db.prepare("SELECT epoch, user_id AS userId, sealed FROM envelopes WHERE vault_id = ?").all(vaultId) as {
      epoch: number;
      userId: string;
      sealed: string;
    }[];
  } finally {
    db.close();
  }
}

/** The epoch keys `account` can open from these sealed envelopes. */
function openable(account: SyncAccount, sealed: string[]): Uint8Array[] {
  return sealed.flatMap((s) => {
    try {
      return [openSealed(fromB64u(s), account.keys)];
    } catch {
      return [];
    }
  });
}

describe("roles, removal and transfer", () => {
  it("role change takes effect for writes", async () => {
    const t = await team();
    const owner = t.owner.account;
    const alice = t.alice;
    const log: string[] = [];
    await changeRole(hostile(owner.api, { log }), owner, await t.ownerKeys(), alice.userId, "reader");
    expect(notGets(log)).toEqual([`POST /vaults/${t.vaultId}/membership`]);
    const chain = (await owner.api.keys(t.vaultId)).membership.sort((a, b) => a.version - b.version);
    expect(chain.at(-1)!.record).toMatchObject({
      version: 4,
      op: "role",
      role: "reader",
      userId: alice.userId,
      boxPublic: b64u(alice.d.account.keys.boxPublic),
      signPublic: b64u(alice.d.account.keys.signPublic),
    });

    // A reader still reads, so no new epoch is needed.
    const reader = await memberKeys(alice.d, alice.ring, t.vaultId);
    expect(reader).toMatchObject({ role: "reader", needsRotation: false, pendingKeys: false, currentEpoch: 1 });
    expect(canWrite(reader)).toBe(false);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    await startMemberEngine(alice.d, reader);
    expect(await alice.d.adapter.read("hello.md")).toBe("hi from the owner\n");
    const refused = await alice.d.account.api.putBlob(t.vaultId, randomId(), randomBytes(64)).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SyncApiError);
    expect((refused as SyncApiError).status).toBe(403);

    // Back to editor: the member's writes reach the owner.
    await changeRole(owner.api, owner, await t.ownerKeys(), alice.userId, "editor");
    const editor = await memberKeys(alice.d, alice.ring, t.vaultId);
    expect(editor).toMatchObject({ role: "editor", needsRotation: false, membershipVersion: 5 });
    expect(canWrite(editor)).toBe(true);
    await alice.d.engine!.stop();
    await alice.d.vault.create("from-alice.md", "written by Alice\n");
    await startMemberEngine(alice.d, editor);
    expect(alice.d.engine!.status.errors).toEqual([]);
    await startMemberEngine(t.owner, await t.ownerKeys());
    expect(await t.owner.adapter.read("from-alice.md")).toBe("written by Alice\n");
  });

  it("removal rotates the key and the removed member cannot decrypt new content", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice, bob } = t;
    // Everything Alice was ever given.
    const held = await alice.d.account.api.keys(t.vaultId);

    const log: string[] = [];
    const keys = await removeMember(hostile(owner.api, { log }), owner, t.keyring, await t.ownerKeys(), alice.userId, []);
    expect(notGets(log)).toEqual([`POST /vaults/${t.vaultId}/membership`, `POST /vaults/${t.vaultId}/epochs`]);
    expect(keys).toMatchObject({ role: "owner", needsRotation: false, pendingKeys: false, currentEpoch: 2, membershipVersion: 4 });
    expect(canWrite(keys)).toBe(true);
    expect(sorted([...keys.members.keys()])).toEqual(sorted([owner.userId, bob.userId]));
    const records = await epochRecords(owner.api, t.vaultId);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ epoch: 2, membershipVersion: 4, membershipHash: keys.headHash });
    expect(sorted(records[1]!.members)).toEqual(sorted([owner.userId, bob.userId]));
    expect(sorted(Object.keys(records[1]!.envelopeHashes))).toEqual(sorted([owner.userId, bob.userId]));
    const oldKey = keys.epochs.get(1)!;
    const newKey = keys.epochs.get(2)!;
    expect(newKey).toHaveLength(32);
    expect(equalBytes(newKey, oldKey)).toBe(false);

    // New content, encrypted under the new epoch.
    await t.owner.engine!.stop();
    await t.owner.vault.create("after.md", "written after the removal\n");
    await startMemberEngine(t.owner, keys);
    expect(t.owner.engine!.status.errors).toEqual([]);
    const after = (await owner.api.changes(t.vaultId, 0)).changes.filter((c) => c.epoch === 2);
    expect(after.length).toBeGreaterThan(0);
    const ad = (c: (typeof after)[number]) => `${t.vaultId}|${c.fileId}|${c.version}`;

    // Bob, who stays, reads it.
    const bobKeys = await memberKeys(bob.d, bob.ring, t.vaultId);
    expect(bobKeys).toMatchObject({ role: "reader", needsRotation: false, currentEpoch: 2 });
    expect(equalBytes(bobKeys.epochs.get(2)!, newKey)).toBe(true);
    await startMemberEngine(bob.d, bobKeys);
    expect(await bob.d.adapter.read("after.md")).toBe("written after the removal\n");

    // Alice gets nothing from the server any more.
    const refused = await alice.d.account.api.keys(t.vaultId).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SyncApiError);
    expect((refused as SyncApiError).status).toBe(404);
    await expect(memberKeys(alice.d, alice.ring, t.vaultId)).rejects.toThrow();
    const stored = storedEnvelopes(t.vaultId);
    expect(stored.filter((e) => e.userId === alice.userId)).toEqual([]);
    expect(stored.some((e) => e.epoch === 2)).toBe(true);

    // Try every envelope she ever got and every one the server stores.
    const opened = openable(alice.d.account, [...held.envelopes.map((e) => e.sealed), ...stored.map((e) => e.sealed)]);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((k) => equalBytes(k, oldKey))).toBe(true);
    expect(opened.some((k) => equalBytes(k, newKey))).toBe(false);
    for (const c of after) {
      for (const k of opened) expect(() => decrypt(k, fromB64u(c.meta), ad(c))).toThrow();
      expect(() => decrypt(newKey, fromB64u(c.meta), ad(c))).not.toThrow();
    }
  });

  it("rotation refuses a member whose pinned key changed", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice, bob } = t;
    // Another of the owner's devices holds other keys for Bob.
    const other = { boxPublic: randomBytes(32), signPublic: randomBytes(32) };
    pinOther(t.keyring, bob.userId, other);
    await t.keyring.save();

    const log: string[] = [];
    const api = hostile(owner.api, { log });
    const ring = await Keyring.load(owner.api, owner);
    const refused = rotateEpoch(api, owner, ring, await t.ownerKeys(), []);
    await expect(refused).rejects.toBeInstanceOf(KeyChangedError);
    // It carries Bob's keys from the chain, for their safety code.
    await expect(refused).rejects.toMatchObject({ userId: bob.userId, keys: { boxPublic: bob.d.account.keys.boxPublic, signPublic: bob.d.account.keys.signPublic } });
    expect(notGets(log)).toEqual([]);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    expect(ring.pins.get(bob.userId)).toMatchObject(other);

    // A removal is refused before its record: the rotation could not follow.
    await expect(removeMember(api, owner, ring, await t.ownerKeys(), alice.userId, [])).rejects.toBeInstanceOf(KeyChangedError);
    expect(notGets(log)).toEqual([]);
    const unchanged = await memberKeys(t.owner, ring, t.vaultId);
    expect(unchanged).toMatchObject({ needsRotation: false, membershipVersion: 3 });
    expect(unchanged.members.has(alice.userId)).toBe(true);

    // Once the owner confirms Bob's real keys, the removal and its rotation go through.
    ring.replacePin(bob.userId, bob.d.account.keys, "safety-code");
    const rotated = await removeMember(api, owner, ring, unchanged, alice.userId, []);
    expect(rotated).toMatchObject({ needsRotation: false, currentEpoch: 2, membershipVersion: 4 });
    expect(sorted(Object.keys((await epochRecords(owner.api, t.vaultId))[1]!.envelopeHashes))).toEqual(
      sorted([owner.userId, bob.userId]),
    );
  });

  it("a removal whose rotation failed is completed by the next rotation", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice, bob } = t;
    let failures = 0;
    const flaky = hostile(owner.api, {
      intercept: (method, path) => {
        if (method !== "POST" || !path.endsWith("/epochs") || failures > 0) return undefined;
        failures++;
        return json({ error: "internal" }, 500);
      },
    });
    await expect(removeMember(flaky, owner, t.keyring, await t.ownerKeys(), alice.userId, [])).rejects.toBeInstanceOf(SyncApiError);
    expect(failures).toBe(1);

    // The removal stands; nobody writes until the rotation is made.
    const waiting = await t.ownerKeys();
    expect(waiting).toMatchObject({ needsRotation: true, membershipVersion: 4, currentEpoch: 1 });
    expect(waiting.members.has(alice.userId)).toBe(false);
    expect(canWrite(waiting)).toBe(false);
    expect((await memberKeys(bob.d, bob.ring, t.vaultId)).needsRotation).toBe(true);
    expect((await alice.d.account.api.keys(t.vaultId).catch((e: unknown) => e)) as SyncApiError).toMatchObject({ status: 404 });

    const rotated = await rotateEpoch(flaky, owner, t.keyring, waiting, []);
    expect(rotated).toMatchObject({ needsRotation: false, currentEpoch: 2, membershipVersion: 4 });
    expect(canWrite(rotated)).toBe(true);
    const records = await epochRecords(owner.api, t.vaultId);
    expect(sorted(records[1]!.members)).toEqual(sorted([owner.userId, bob.userId]));
    const bobKeys = await memberKeys(bob.d, bob.ring, t.vaultId);
    expect(bobKeys).toMatchObject({ needsRotation: false, currentEpoch: 2 });
    const newKey = rotated.epochs.get(2)!;
    expect(openable(alice.d.account, storedEnvelopes(t.vaultId).map((e) => e.sealed)).some((k) => equalBytes(k, newKey))).toBe(
      false,
    );
  });

  it("a server that rolls the chain back gets no epoch", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice } = t;
    const before = await owner.api.keys(t.vaultId);

    // After the remove, the server serves the chain from before it.
    const log: string[] = [];
    const removed = () => log.some((l) => l.startsWith("POST") && l.endsWith("/membership"));
    const hiding = hostile(owner.api, {
      log,
      edit: (method, path) => (method === "GET" && path.endsWith("/keys") && removed() ? before : undefined),
    });
    await expect(removeMember(hiding, owner, t.keyring, await t.ownerKeys(), alice.userId, [])).rejects.toBeInstanceOf(TrustError);
    expect(notGets(log)).toEqual([`POST /vaults/${t.vaultId}/membership`]);

    // A rotation the server calls stale, then answers with the old chain.
    const waiting = await t.ownerKeys();
    expect(waiting.needsRotation).toBe(true);
    const log2: string[] = [];
    const posted = () => log2.some((l) => l.startsWith("POST") && l.endsWith("/epochs"));
    const rollback = hostile(owner.api, {
      log: log2,
      intercept: (method, path) => (method === "POST" && path.endsWith("/epochs") ? json({ error: "stale" }, 409) : undefined),
      edit: (method, path) => (method === "GET" && path.endsWith("/keys") && posted() ? before : undefined),
    });
    await expect(rotateEpoch(rollback, owner, t.keyring, waiting, [])).rejects.toBeInstanceOf(TrustError);
    // One refused attempt, sealed to Bob and the owner only; none to Alice.
    expect(notGets(log2)).toEqual([`POST /vaults/${t.vaultId}/epochs`]);
    // A rotation whose first load is already the old chain posts nothing.
    const log3: string[] = [];
    const rolledBack = hostile(owner.api, {
      log: log3,
      edit: (method, path) => (method === "GET" && path.endsWith("/keys") ? before : undefined),
    });
    await expect(rotateEpoch(rolledBack, owner, t.keyring, waiting, [])).rejects.toBeInstanceOf(TrustError);
    expect(notGets(log3)).toEqual([]);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    expect(await t.ownerKeys()).toMatchObject({ needsRotation: true });
  });

  it("a server that forks the chain at a version seen before is refused", async () => {
    const { owner, vaultId, keyring } = await ownerVault();
    const account = owner.account;
    const first = await loadEngineKeys(account.api, account, vaultId, keyring, undefined, []);
    const alice = await sharingUser(server, "alice");
    await addMember(account, vaultId, first.keys.epochs, alice, "editor");
    const seen = await loadEngineKeys(account.api, account, vaultId, keyring, first.head, []);
    expect(seen.head).toMatchObject({ membershipVersion: 2, headHash: seen.keys.headHash });

    // Another record at version 2, signed with the owner's key (a server
    // with a lost device's keys could), alone or with more after it.
    const bob = await sharingUser(server, "bob");
    const genesis = (await account.api.keys(vaultId)).membership.find((m) => m.version === 1)!;
    const other = nextRecord(genesis.record, "add", memberOf(bob), "reader", account.keys);
    const longer = nextRecord(other.record, "role", memberOf(bob), "editor", account.keys);
    const forked = (extra: typeof other[]) =>
      tamperedApi(account, { keys: (k) => void (k.membership = [genesis, ...extra]) });
    for (const chain of [[other], [other, longer]]) {
      await expect(loadEngineKeys(forked(chain), account, vaultId, keyring, seen.head, [])).rejects.toBeInstanceOf(ChainForkError);
    }
    // A head saved before hashes were kept takes the fork's version 2 as new.
    const { membershipVersion, epoch } = seen.head;
    await expect(loadEngineKeys(forked([other]), account, vaultId, keyring, { membershipVersion, epoch }, [])).resolves.toBeTruthy();
    // The real chain still loads.
    await expect(loadEngineKeys(account.api, account, vaultId, keyring, seen.head, [])).resolves.toBeTruthy();
  });

  it("revoking an invite always rotates the key", async () => {
    const o = await ownerVault();
    const owner = o.owner.account;
    const alice = await join(o.owner, o.keyring, o.vaultId, "editor", "Alice");
    // One invite accepted and waiting for activation, one still open.
    const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
    const acceptedLink = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "reader");
    const openLink = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
    const pending = await memberDevice("Pending");
    const pendingRing = await Keyring.load(pending.account.api, pending.account);
    await acceptInvite(pending.account.api, pending.account, pendingRing, acceptedLink);
    expect((await pending.account.api.vaults()).find((v) => v.id === o.vaultId)?.status).toBe("pending");

    const accepted = parseInviteLink(acceptedLink).inviteId;
    const log: string[] = [];
    const rotated = await revokeInvite(hostile(owner.api, { log }), owner, o.keyring, keys, accepted, []);
    expect(notGets(log)).toEqual([`DELETE /vaults/${o.vaultId}/invites/${accepted}`, `POST /vaults/${o.vaultId}/epochs`]);
    expect(rotated).toMatchObject({ needsRotation: false, currentEpoch: 2 });
    expect(o.keyring.invites.has(accepted)).toBe(false);
    expect((await Keyring.load(owner.api, owner)).invites.has(accepted)).toBe(false);
    expect((await owner.api.listInvites(o.vaultId)).map((i) => i.id)).toEqual([parseInviteLink(openLink).inviteId]);
    // The pending member and its envelopes are gone; the new key went to members only.
    expect((await pending.account.api.vaults()).some((v) => v.id === o.vaultId)).toBe(false);
    expect(storedEnvelopes(o.vaultId).filter((e) => e.userId === pending.account.userId)).toEqual([]);
    const records = await epochRecords(owner.api, o.vaultId);
    expect(sorted(records[1]!.members)).toEqual(sorted([owner.userId, alice.userId]));
    expect((await memberKeys(alice.d, alice.ring, o.vaultId)).currentEpoch).toBe(2);

    // An open invite too, and one already gone (404) still rotates.
    const open = parseInviteLink(openLink).inviteId;
    expect((await revokeInvite(owner.api, owner, o.keyring, rotated, open, [])).currentEpoch).toBe(3);
    expect(await owner.api.listInvites(o.vaultId)).toEqual([]);
    const again = await revokeInvite(owner.api, owner, o.keyring, await memberKeys(o.owner, o.keyring, o.vaultId), open, []);
    expect(again).toMatchObject({ currentEpoch: 4, needsRotation: false });
    expect(o.keyring.invites.size).toBe(0);
  });

  it("transfer waits until the owner's open invites are revoked or finished", async () => {
    const t = await team();
    const owner = t.owner.account;
    const keys = await t.ownerKeys();
    const inviteId = parseInviteLink(await createInvite(owner.api, owner, t.keyring, keys, "Team notes", "reader")).inviteId;
    const log: string[] = [];
    await expect(transferOwnership(hostile(owner.api, { log }), owner, t.keyring, keys, t.alice.userId, [])).rejects.toThrow(
      "Revoke or finish the open invites first",
    );
    expect(notGets(log)).toEqual([]);
    expect(await head(owner.api, t.vaultId)).toBe(keys.membershipVersion);

    const rotated = await revokeInvite(owner.api, owner, t.keyring, keys, inviteId, []);
    await transferOwnership(owner.api, owner, t.keyring, rotated, t.alice.userId, []);
    expect((await t.ownerKeys()).ownerId).toBe(t.alice.userId);
  });

  it("transfer lets the new owner invite and remove", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice, bob } = t;
    const log: string[] = [];
    await transferOwnership(hostile(owner.api, { log }), owner, t.keyring, await t.ownerKeys(), alice.userId, []);
    expect(notGets(log).filter((l) => !l.endsWith("/me/keyring"))).toEqual([`POST /vaults/${t.vaultId}/membership`]);
    const chain = (await owner.api.keys(t.vaultId)).membership.sort((a, b) => a.version - b.version);
    expect(chain.at(-1)!.record).toMatchObject({
      version: 4,
      op: "transfer",
      role: "owner",
      userId: alice.userId,
      boxPublic: b64u(alice.d.account.keys.boxPublic),
      signPublic: b64u(alice.d.account.keys.signPublic),
    });
    // The keyring keeps the old owner pinned (here its own entry, made now):
    // the transfer is signed by that key, so the chain still verifies.
    expect(t.keyring.pinFor(t.vaultId)).toEqual(self(owner));
    expect((await Keyring.load(owner.api, owner)).pinFor(t.vaultId)).toEqual(self(owner));
    // No rotation: that is the new owner's to make.
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    // The old owner still loads with its pin, now as an editor who waits.
    const waiting = await memberKeys(t.owner, t.keyring, t.vaultId);
    expect(waiting).toMatchObject({ role: "editor", ownerId: alice.userId, needsRotation: true, currentEpoch: 1 });
    expect(canWrite(waiting)).toBe(false);
    expect(await memberKeys(bob.d, bob.ring, t.vaultId)).toMatchObject({ needsRotation: true });

    // The new owner's device must rotate before anyone writes.
    const handed = await memberKeys(alice.d, alice.ring, t.vaultId);
    expect(handed).toMatchObject({ role: "owner", ownerId: alice.userId, needsRotation: true, takeoverVersion: 4 });
    expect(canWrite(handed)).toBe(false);
    expect(alice.ring.pins.has(bob.userId)).toBe(false);
    const rotated = await rotateEpoch(alice.d.account.api, alice.d.account, alice.ring, handed, []);
    expect(rotated).toMatchObject({ role: "owner", needsRotation: false, currentEpoch: 2 });
    expect(canWrite(rotated)).toBe(true);
    const records = await epochRecords(owner.api, t.vaultId);
    expect(records[1]).toMatchObject({ membershipVersion: 4, membershipHash: rotated.headHash });
    expect(sorted(records[1]!.members)).toEqual(sorted([owner.userId, alice.userId, bob.userId]));
    // Members it had not pinned are pinned from the verified chain.
    expect(alice.ring.pins.get(bob.userId)).toMatchObject({ ...memberKeysOf(bob.d.account), via: "chain" });
    expect((await Keyring.load(alice.d.account.api, alice.d.account)).pins.get(bob.userId)?.via).toBe("chain");

    // Both sides, and Bob, load without waiting; the old owner with its old pin.
    expect(t.keyring.pinFor(t.vaultId)).toEqual(self(owner));
    const former = await memberKeys(t.owner, t.keyring, t.vaultId);
    expect(former).toMatchObject({ role: "editor", needsRotation: false, currentEpoch: 2 });
    expect(canWrite(former)).toBe(true);
    expect(await memberKeys(alice.d, alice.ring, t.vaultId)).toMatchObject({ needsRotation: false, currentEpoch: 2 });
    expect(await memberKeys(bob.d, bob.ring, t.vaultId)).toMatchObject({ needsRotation: false, currentEpoch: 2 });

    // The new owner invites Carol, then removes the former owner.
    const carol = await join(alice.d, alice.ring, t.vaultId, "editor", "Carol");
    expect(carol.ring.pinFor(t.vaultId)).toEqual({ ownerId: alice.userId, ownerSignPublic: alice.d.account.keys.signPublic });
    const after = await removeMember(
      alice.d.account.api,
      alice.d.account,
      alice.ring,
      await memberKeys(alice.d, alice.ring, t.vaultId),
      owner.userId, [],
    );
    expect(after).toMatchObject({ needsRotation: false, currentEpoch: 3 });
    expect(sorted([...after.members.keys()])).toEqual(sorted([alice.userId, bob.userId, carol.userId]));
    expect((await owner.api.keys(t.vaultId).catch((e: unknown) => e)) as SyncApiError).toMatchObject({ status: 404 });
    expect(await memberKeys(carol.d, carol.ring, t.vaultId)).toMatchObject({ role: "editor", currentEpoch: 3, needsRotation: false });
    expect(await memberKeys(bob.d, bob.ring, t.vaultId)).toMatchObject({ currentEpoch: 3, needsRotation: false });
    const newest = after.epochs.get(3)!;
    expect(openable(owner, storedEnvelopes(t.vaultId).map((e) => e.sealed)).some((k) => equalBytes(k, newest))).toBe(false);
  });

  it("rotation from stale keys seals to members added since", async () => {
    const t = await team();
    const owner = t.owner.account;
    // Keys the UI loaded before Carol joined (head 3).
    const stale = await t.ownerKeys();
    const carol = await join(t.owner, t.keyring, t.vaultId, "editor", "Carol");
    const rotated = await rotateEpoch(owner.api, owner, t.keyring, stale, []);
    expect(rotated).toMatchObject({ needsRotation: false, currentEpoch: 2, membershipVersion: 4 });
    const second = (await epochRecords(owner.api, t.vaultId))[1]!;
    expect(second).toMatchObject({ membershipVersion: 4, membershipHash: rotated.headHash });
    expect(sorted(second.members)).toEqual(sorted([owner.userId, t.alice.userId, t.bob.userId, carol.userId]));
    expect(await memberKeys(carol.d, carol.ring, t.vaultId)).toMatchObject({ currentEpoch: 2, needsRotation: false });

    // Revoking from stale keys: a member activated meanwhile stays and gets
    // the key, and the revocation says so instead of reporting success.
    const link = await createInvite(owner.api, owner, t.keyring, rotated, "Team notes", "reader");
    const inviteId = parseInviteLink(link).inviteId;
    const dave = await memberDevice("Dave");
    const daveRing = await Keyring.load(dave.account.api, dave.account);
    await acceptInvite(dave.account.api, dave.account, daveRing, link);
    expect(await activatePending(owner.api, owner, t.keyring, await t.ownerKeys())).toEqual({ activated: 1, warnings: [], keyChanges: [] });
    const joined = await revokeInvite(owner.api, owner, t.keyring, rotated, inviteId, []).catch((e: unknown) => e);
    expect(joined).toBeInstanceOf(InviteAlreadyJoinedError);
    expect((joined as InviteAlreadyJoinedError).userIds).toEqual([dave.account.userId]);
    expect(await t.ownerKeys()).toMatchObject({ needsRotation: false, currentEpoch: 3, membershipVersion: 5 });
    expect((await epochRecords(owner.api, t.vaultId))[2]!.members).toContain(dave.account.userId);
    expect(await memberKeys(dave, daveRing, t.vaultId)).toMatchObject({ role: "reader", currentEpoch: 3, needsRotation: false });
  });

  it("a member added while rotating gets the next epoch", async () => {
    const t = await team();
    const owner = t.owner.account;
    const link = await createInvite(owner.api, owner, t.keyring, await t.ownerKeys(), "Team notes", "editor");
    const carol = await memberDevice("Carol");
    const carolRing = await Keyring.load(carol.account.api, carol.account);
    await acceptInvite(carol.account.api, carol.account, carolRing, link);

    // Another owner device activates Carol right after the epoch is posted.
    const posts: string[] = [];
    const f: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const path = new URL(String(input)).pathname;
      if (init?.method === "POST" && path.endsWith("/epochs") && res.ok) {
        posts.push(path);
        if (posts.length === 1) {
          const phoneRing = await Keyring.load(owner.api, owner);
          expect(await activatePending(owner.api, owner, phoneRing, await t.ownerKeys())).toMatchObject({ activated: 1 });
        }
      }
      return res;
    };
    const racing = new SyncApi(owner.api.baseUrl, f);
    racing.token = owner.api.token;
    const rotated = await rotateEpoch(racing, owner, t.keyring, await t.ownerKeys(), []);
    expect(posts).toHaveLength(2);
    expect(rotated).toMatchObject({ needsRotation: false, currentEpoch: 3, membershipVersion: 4 });
    const records = await epochRecords(owner.api, t.vaultId);
    expect(records[1]!.members).not.toContain(carol.account.userId);
    expect(records[2]).toMatchObject({ membershipVersion: 4 });
    expect(records[2]!.members).toContain(carol.account.userId);
    expect(await memberKeys(carol, carolRing, t.vaultId)).toMatchObject({ role: "editor", currentEpoch: 3, needsRotation: false });
  });

  it("a revocation whose rotation failed is completed by retrying it", async () => {
    const t = await team();
    const owner = t.owner.account;
    const keys = await t.ownerKeys();
    const failing = parseInviteLink(await createInvite(owner.api, owner, t.keyring, keys, "Team notes", "editor")).inviteId;
    const pinned = parseInviteLink(await createInvite(owner.api, owner, t.keyring, keys, "Team notes", "reader")).inviteId;

    // The epoch POST fails: the invite is gone on the server, but the keyring keeps it for the retry.
    const flaky = hostile(owner.api, {
      intercept: (method, path) => (method === "POST" && path.endsWith("/epochs") ? json({ error: "internal" }, 500) : undefined),
    });
    await expect(revokeInvite(flaky, owner, t.keyring, keys, failing, [])).rejects.toBeInstanceOf(SyncApiError);
    expect((await owner.api.listInvites(t.vaultId)).map((i) => i.id)).toEqual([pinned]);
    expect(t.keyring.invites.has(failing)).toBe(true);
    expect((await Keyring.load(owner.api, owner)).invites.has(failing)).toBe(true);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    const retried = await revokeInvite(owner.api, owner, t.keyring, keys, failing, []);
    expect(retried).toMatchObject({ needsRotation: false, currentEpoch: 2 });
    expect(t.keyring.invites.has(failing)).toBe(false);
    expect((await Keyring.load(owner.api, owner)).invites.has(failing)).toBe(false);

    // A changed pin: refused before anything is deleted.
    const real = t.keyring.pins.get(t.bob.userId)!;
    pinOther(t.keyring, t.bob.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) });
    const log: string[] = [];
    await expect(revokeInvite(hostile(owner.api, { log }), owner, t.keyring, retried, pinned, [])).rejects.toBeInstanceOf(
      KeyChangedError,
    );
    expect(notGets(log)).toEqual([]);
    expect((await owner.api.listInvites(t.vaultId)).map((i) => i.id)).toEqual([pinned]);
    expect(t.keyring.invites.has(pinned)).toBe(true);
    t.keyring.replacePin(t.bob.userId, real, "safety-code");
    const done = await revokeInvite(owner.api, owner, t.keyring, retried, pinned, []);
    expect(done).toMatchObject({ needsRotation: false, currentEpoch: 3 });
    expect(await owner.api.listInvites(t.vaultId)).toEqual([]);
    expect(t.keyring.invites.size).toBe(0);
  });

  it("a revoked invite is never activated while its rotation is pending", async () => {
    const o = await ownerVault();
    const owner = o.owner.account;
    const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
    const link = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
    const inviteId = parseInviteLink(link).inviteId;
    // The link leaked and Eve accepted it.
    const eve = await memberDevice("Eve");
    const eveRing = await Keyring.load(eve.account.api, eve.account);
    await acceptInvite(eve.account.api, eve.account, eveRing, link);

    // A server that ignores the delete and fails the epoch.
    const evil = hostile(owner.api, {
      intercept: (method, path) =>
        method === "DELETE" && path.includes("/invites/")
          ? new Response(null, { status: 204 })
          : method === "POST" && path.endsWith("/epochs")
            ? json({ error: "internal" }, 500)
            : undefined,
    });
    await expect(revokeInvite(evil, owner, o.keyring, keys, inviteId, [])).rejects.toBeInstanceOf(SyncApiError);
    expect(o.keyring.invites.get(inviteId)?.revoking).toBe(true);
    expect((await Keyring.load(owner.api, owner)).invites.get(inviteId)?.revoking).toBe(true);
    expect((await owner.api.listInvites(o.vaultId)).map((i) => i.status)).toEqual(["accepted"]);

    // The next pass deletes the invite again and adds nobody, even after the
    // keyring says it expired.
    const ring = await Keyring.load(owner.api, owner);
    ring.invites.set(inviteId, { ...ring.invites.get(inviteId)!, expiresAt: Date.now() - 1000 });
    await ring.save();
    const log: string[] = [];
    expect(await activatePending(hostile(owner.api, { log }), owner, ring, await memberKeys(o.owner, ring, o.vaultId))).toEqual({
      activated: 0,
      warnings: [],
      keyChanges: [],
    });
    expect(writes(log)).toEqual([]);
    expect(log).toContain(`DELETE /vaults/${o.vaultId}/invites/${inviteId}`);
    expect(await head(owner.api, o.vaultId)).toBe(1);
    expect(await owner.api.listInvites(o.vaultId)).toEqual([]);
    expect((await eve.account.api.vaults()).some((v) => v.id === o.vaultId)).toBe(false);
    expect(ring.invites.get(inviteId)?.revoking).toBe(true);
    expect((await Keyring.load(owner.api, owner)).invites.has(inviteId)).toBe(true);
    // Pruning leaves it too.
    expect((await activatePending(owner.api, owner, ring, await memberKeys(o.owner, ring, o.vaultId))).activated).toBe(0);
    expect(ring.invites.get(inviteId)?.revoking).toBe(true);

    // A retry completes the rotation, even on keys that wait for one, and drops the entry.
    const done = await revokeInvite(owner.api, owner, ring, { ...keys, needsRotation: true }, inviteId, []);
    expect(done).toMatchObject({ needsRotation: false, currentEpoch: 2 });
    expect(ring.invites.has(inviteId)).toBe(false);
    expect((await Keyring.load(owner.api, owner)).invites.has(inviteId)).toBe(false);
    await expect(memberKeys(eve, eveRing, o.vaultId)).rejects.toThrow();
  });

  it("revoking an invite someone was activated from meanwhile says they joined", async () => {
    const o = await ownerVault();
    const owner = o.owner.account;
    const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
    const link = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
    const inviteId = parseInviteLink(link).inviteId;
    const eve = await memberDevice("Eve");
    await acceptInvite(eve.account.api, eve.account, await Keyring.load(eve.account.api, eve.account), link);

    // The owner's phone activates Eve just before this device stores its mark.
    let raced = false;
    const racing = hooked(owner.api, async (method, path) => {
      if (raced || method !== "PUT" || !path.endsWith("/keyring")) return undefined;
      raced = true;
      const phone = await Keyring.load(owner.api, owner);
      expect((await activatePending(owner.api, owner, phone, await memberKeys(o.owner, phone, o.vaultId))).activated).toBe(1);
      return undefined;
    });
    const ring = await Keyring.load(racing, owner);
    const err = await revokeInvite(racing, owner, ring, keys, inviteId, []).catch((e: unknown) => e);
    expect(raced).toBe(true);
    expect(err).toBeInstanceOf(InviteAlreadyJoinedError);
    expect((err as InviteAlreadyJoinedError).userIds).toEqual([eve.account.userId]);
    expect((err as Error).message).toMatch(/already joined.*[Rr]emove them/);
    // The revocation itself finished: a new key, and the entry is gone.
    const after = await memberKeys(o.owner, o.keyring, o.vaultId);
    expect(after.currentEpoch).toBe(2);
    expect(after.members.has(eve.account.userId)).toBe(true);
    expect(ring.invites.has(inviteId)).toBe(false);
  });

  it("a revocation mark whose save failed is stored by the retry", async () => {
    const o = await ownerVault();
    const owner = o.owner.account;
    const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
    const link = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
    const inviteId = parseInviteLink(link).inviteId;
    const eve = await memberDevice("Eve");
    const eveRing = await Keyring.load(eve.account.api, eve.account);
    await acceptInvite(eve.account.api, eve.account, eveRing, link);

    // The first keyring write fails; then the server ignores the delete and fails the epoch.
    let failPut = true;
    const log: string[] = [];
    const evil = hostile(owner.api, {
      log,
      intercept: (method, path) => {
        if (method === "PUT" && path.endsWith("/keyring") && failPut) {
          failPut = false;
          return json({ error: "internal" }, 500);
        }
        if (method === "DELETE" && path.includes("/invites/")) return new Response(null, { status: 204 });
        if (method === "POST" && path.endsWith("/epochs")) return json({ error: "internal" }, 500);
        return undefined;
      },
    });
    const ring = await Keyring.load(evil, owner);
    await expect(revokeInvite(evil, owner, ring, keys, inviteId, [])).rejects.toBeInstanceOf(SyncApiError);
    // Nothing was deleted before the mark was stored.
    expect(log.filter((l) => l.startsWith("DELETE"))).toEqual([]);
    expect((await Keyring.load(owner.api, owner)).invites.get(inviteId)?.revoking).toBeUndefined();
    await expect(revokeInvite(evil, owner, ring, keys, inviteId, [])).rejects.toBeInstanceOf(SyncApiError);
    expect(log.filter((l) => l.startsWith("DELETE"))).toHaveLength(1);

    // Every device now sees the mark, and none activates Eve.
    const other = await Keyring.load(owner.api, owner);
    expect(other.invites.get(inviteId)?.revoking).toBe(true);
    expect(await activatePending(owner.api, owner, other, await memberKeys(o.owner, other, o.vaultId))).toEqual({
      activated: 0,
      warnings: [],
      keyChanges: [],
    });
    expect(await head(owner.api, o.vaultId)).toBe(1);
    expect((await eve.account.api.vaults()).some((v) => v.id === o.vaultId)).toBe(false);
    expect((await revokeInvite(owner.api, owner, other, keys, inviteId, [])).currentEpoch).toBe(2);
    expect(other.invites.has(inviteId)).toBe(false);
  });

  it("an invite marked while its acceptance is recorded is not activated", async () => {
    const o = await ownerVault();
    const owner = o.owner.account;
    const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
    const link = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
    const inviteId = parseInviteLink(link).inviteId;
    const eve = await memberDevice("Eve");
    const eveRing = await Keyring.load(eve.account.api, eve.account);
    await acceptInvite(eve.account.api, eve.account, eveRing, link);

    // Another owner device marks the invite just before this one records the acceptance.
    let marked = false;
    const racing = hooked(owner.api, async (method, path) => {
      if (marked || method !== "PUT" || !path.endsWith("/keyring")) return;
      marked = true;
      const phone = await Keyring.load(owner.api, owner);
      phone.invites.set(inviteId, { ...phone.invites.get(inviteId)!, revoking: true });
      await phone.save();
    });
    const ring = await Keyring.load(racing, owner);
    const log: string[] = [];
    const watched = hostile(racing, { log });
    expect(await activatePending(watched, owner, ring, await memberKeys(o.owner, ring, o.vaultId))).toEqual({
      activated: 0,
      warnings: [],
      keyChanges: [],
    });
    expect(marked).toBe(true);
    expect(writes(log)).toEqual([]);
    expect(await head(owner.api, o.vaultId)).toBe(1);
    expect(await owner.api.listInvites(o.vaultId)).toEqual([]);
    expect((await eve.account.api.vaults()).some((v) => v.id === o.vaultId)).toBe(false);
    expect((await Keyring.load(owner.api, owner)).invites.get(inviteId)?.revoking).toBe(true);
  });

  for (const mode of ["marked", "revoked"] as const) {
    it(`an invite ${mode} by another device during an earlier invite's save is not activated`, async () => {
      const o = await ownerVault();
      const owner = o.owner.account;
      const keys = await memberKeys(o.owner, o.keyring, o.vaultId);
      const people: Device[] = [];
      const ids: string[] = [];
      for (const name of ["First", "Eve"]) {
        const link = await createInvite(owner.api, owner, o.keyring, keys, "Team notes", "editor");
        ids.push(parseInviteLink(link).inviteId);
        const d = await memberDevice(name);
        await acceptInvite(d.account.api, d.account, await Keyring.load(d.account.api, d.account), link);
        people.push(d);
      }
      // The pass takes the invites in id order: Eve's must come second.
      const second = ids[0]! < ids[1]! ? 1 : 0;
      const eveId = ids[second]!;
      const eve = people[second]!;
      const first = people[1 - second]!;
      let raced = false;
      const racing = hooked(owner.api, async (method, path) => {
        if (raced || method !== "PUT" || !path.endsWith("/keyring")) return;
        raced = true;
        const phone = await Keyring.load(owner.api, owner);
        if (mode === "marked") {
          phone.invites.set(eveId, { ...phone.invites.get(eveId)!, revoking: true });
          await phone.save();
        } else {
          await revokeInvite(owner.api, owner, phone, await memberKeys(o.owner, phone, o.vaultId), eveId, []);
        }
      });
      const ring = await Keyring.load(racing, owner);
      const result = await activatePending(racing, owner, ring, await memberKeys(o.owner, ring, o.vaultId));
      expect(raced).toBe(true);
      expect(result.activated).toBe(1);
      const chain = (await owner.api.keys(o.vaultId)).membership.map((m) => m.record.userId);
      expect(chain).toContain(first.account.userId);
      expect(chain).not.toContain(eve.account.userId);
      expect((await eve.account.api.vaults()).some((v) => v.id === o.vaultId && v.status === "active")).toBe(false);
      const stored = (await Keyring.load(owner.api, owner)).invites.get(eveId);
      if (mode === "marked") expect(stored?.revoking).toBe(true);
      else expect(stored).toBeUndefined();
    });
  }

  it("revoking with stale keys never rotates below them", async () => {
    const t = await team();
    const owner = t.owner.account;
    const stale = await t.ownerKeys();
    const before = await owner.api.keys(t.vaultId);
    const inviteId = parseInviteLink(await createInvite(owner.api, owner, t.keyring, stale, "Team notes", "reader")).inviteId;
    // Alice is removed (head 4, epoch 2) after the UI loaded its keys.
    await removeMember(owner.api, owner, t.keyring, await t.ownerKeys(), t.alice.userId, []);

    // The first load is honest; every later one is the chain from before the removal.
    let loads = 0;
    const log: string[] = [];
    const rollback = hostile(owner.api, {
      log,
      edit: (method, path) => (method === "GET" && path.endsWith("/keys") && ++loads > 1 ? before : undefined),
    });
    await expect(revokeInvite(rollback, owner, t.keyring, stale, inviteId, [])).rejects.toBeInstanceOf(TrustError);
    expect(log.filter((l) => l.startsWith("POST"))).toEqual([]);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(2);
  });

  it("a rotation refuses keys that lost an epoch", async () => {
    const t = await team();
    const owner = t.owner.account;
    const rotated = await rotateEpoch(owner.api, owner, t.keyring, await t.ownerKeys(), []);
    expect(rotated.currentEpoch).toBe(2);
    // The server hides epoch 2 behind the same chain.
    const log: string[] = [];
    const hiding = hostile(owner.api, {
      log,
      edit: (method, path, body) => {
        if (method !== "GET" || !path.endsWith("/keys")) return;
        const k = body as { epochs: { epoch: number }[]; envelopes: { epoch: number }[] };
        k.epochs = k.epochs.filter((e) => e.epoch < 2);
        k.envelopes = k.envelopes.filter((e) => e.epoch < 2);
      },
    });
    await expect(rotateEpoch(hiding, owner, t.keyring, rotated, [])).rejects.toBeInstanceOf(TrustError);
    expect(notGets(log)).toEqual([]);
  });

  it("only the owner, with usable keys, changes membership", async () => {
    const t = await team();
    const owner = t.owner.account;
    const { alice, bob } = t;
    const keys = await t.ownerKeys();
    const inviteId = parseInviteLink(await createInvite(owner.api, owner, t.keyring, keys, "Team notes", "reader")).inviteId;
    const log: string[] = [];
    const watched = hostile(owner.api, { log });
    const all = (api: SyncApi, account: SyncAccount, ring: Keyring, k: VaultKeys) => [
      () => changeRole(api, account, k, bob.userId, "editor"),
      () => removeMember(api, account, ring, k, bob.userId, []),
      () => transferOwnership(api, account, ring, k, alice.userId, []),
      () => revokeInvite(api, account, ring, k, inviteId, []),
      () => rotateEpoch(api, account, ring, k, []),
    ];
    const refuses = async (fns: (() => Promise<unknown>)[]) => {
      for (const f of fns) await expect(f()).rejects.toThrow(Error);
    };

    // An editor, even one told by the server it is the owner.
    const editor = await memberKeys(alice.d, alice.ring, t.vaultId);
    await refuses(all(hostile(alice.d.account.api, { log }), alice.d.account, alice.ring, editor));
    await refuses(all(watched, alice.d.account, alice.ring, { ...editor, role: "owner" }));
    // Keys that are not all owner-issued.
    await refuses(all(watched, owner, t.keyring, { ...keys, pendingKeys: true }));
    // A vault waiting for a rotation: only removal and the rotation itself go on.
    await refuses(all(watched, owner, t.keyring, { ...keys, needsRotation: true }).slice(0, 1));
    await refuses(all(watched, owner, t.keyring, { ...keys, needsRotation: true }).slice(2, 4));
    // Targets the rules forbid.
    await refuses([
      () => changeRole(watched, owner, keys, owner.userId, "reader"),
      () => changeRole(watched, owner, keys, randomId(), "reader"),
      () => changeRole(watched, owner, keys, bob.userId, "owner" as "editor"),
      () => removeMember(watched, owner, t.keyring, keys, owner.userId, []),
      () => removeMember(watched, owner, t.keyring, keys, randomId(), []),
      () => transferOwnership(watched, owner, t.keyring, keys, bob.userId, []),
      () => transferOwnership(watched, owner, t.keyring, keys, owner.userId, []),
      () => transferOwnership(watched, owner, t.keyring, keys, randomId(), []),
    ]);
    // A transfer to keys other than the pinned ones.
    pinOther(t.keyring, alice.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) });
    await expect(transferOwnership(watched, owner, t.keyring, keys, alice.userId, [])).rejects.toBeInstanceOf(KeyChangedError);
    expect(t.keyring.pinFor(t.vaultId)).toBeUndefined();

    expect(notGets(log)).toEqual([]);
    expect(await head(owner.api, t.vaultId)).toBe(3);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
    expect((await owner.api.listInvites(t.vaultId)).map((i) => i.id)).toEqual([inviteId]);
  });

  it("an owner waiting for its own rekey signs nothing", async () => {
    const t = await team();
    const owner = t.owner.account;
    const link = await createInvite(owner.api, owner, t.keyring, await t.ownerKeys(), "Team notes", "reader");
    const member = await memberDevice();
    await acceptInvite(member.account.api, member.account, await Keyring.load(member.account.api, member.account), link);
    // Its own vault anchors through the pin of its old key.
    const pin = { ownerId: owner.userId, ownerSignPublic: owner.keys.signPublic };
    await owner.replaceKeys(t.user.password, "the owner's new password");
    const keys = await loadVaultKeys(owner.api, owner, t.vaultId, pin);
    expect(keys.role).toBe("owner");
    expect(keys.awaitingRekey).toBe(true);

    // The chain still names the old owner key: anything the new key signed
    // would break the vault for every member.
    const log: string[] = [];
    const watched = hostile(owner.api, { log });
    const { inviteId } = parseInviteLink(link);
    for (const f of [
      () => createInvite(watched, owner, t.keyring, keys, "Team notes", "editor"),
      () => changeRole(watched, owner, keys, t.bob.userId, "editor"),
      () => removeMember(watched, owner, t.keyring, keys, t.bob.userId, []),
      () => transferOwnership(watched, owner, t.keyring, keys, t.alice.userId, []),
      () => revokeInvite(watched, owner, t.keyring, keys, inviteId, []),
      () => rotateEpoch(watched, owner, t.keyring, keys, []),
    ]) {
      await expect(f()).rejects.toThrow(Error);
    }
    expect(await activatePending(watched, owner, t.keyring, keys)).toEqual({ activated: 0, warnings: [], keyChanges: [] });
    expect(await ownerDuties(watched, owner, t.keyring, keys, [])).toEqual({ changed: false, warnings: [], keyChanges: [], notices: [] });
    expect(notGets(log)).toEqual([]);
    expect(await head(owner.api, t.vaultId)).toBe(3);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);
  });
});

describe("members' key changes", () => {
  /** A team whose reader Bob is also an editor in a second vault of the
   * owner's. Bob replaces his keys and only the first vault records it. */
  async function rekeyedInOne() {
    const t = await team();
    const owner = t.owner.account;
    const second = await createRemoteVault(owner.api, owner, "Second");
    const link = await createInvite(owner.api, owner, t.keyring, second.keys, "Second", "editor");
    const bob = t.bob.d.account;
    await acceptInvite(bob.api, bob, t.bob.ring, link);
    const fresh = await memberKeys(t.owner, t.keyring, second.vaultId);
    expect(await activatePending(owner.api, owner, t.keyring, fresh)).toMatchObject({ activated: 1 });

    const old = memberOf(bob);
    await bob.replaceKeys("engine test password", "bob's new password");
    const entry = rekeyRecord(await headRecord(owner.api, t.vaultId), old, memberOf(bob), "reader", bob.keys, owner.keys);
    await owner.api.appendMembership(t.vaultId, entry);
    const was = { boxPublic: old.boxPublic, signPublic: old.signPublic };
    return { t, owner, bob, was, now: memberKeysOf(bob), second: second.vaultId };
  }

  it("a key still named by a not-yet-rekeyed vault is accepted as waiting", async () => {
    const { t, owner, bob, was, now, second } = await rekeyedInOne();
    // The owner's duties make the epoch the rekey waits for, and follow it.
    const duties = await ownerDuties(owner.api, owner, t.keyring, await t.ownerKeys(), []);
    expect(duties).toMatchObject({ changed: true, warnings: [], keyChanges: [] });
    expect(duties.notices).toEqual([{ userId: bob.userId, old: was, new: now, at: expect.any(Number) }]);
    expect(t.keyring.pins.get(bob.userId)).toMatchObject({ ...now, via: "chain", previous: [was] });
    expect((await Keyring.load(owner.api, owner)).pins.get(bob.userId)).toMatchObject({ ...now, previous: [was] });
    const first = await t.ownerKeys();
    expect(first).toMatchObject({ currentEpoch: 2, needsRotation: false });

    // The second vault still names Bob's old keys: waiting, not a change.
    const notices: KeyNotice[] = [];
    const rotated = await rotateEpoch(owner.api, owner, t.keyring, await memberKeys(t.owner, t.keyring, second), notices);
    expect(notices).toEqual([]);
    expect(rotated.currentEpoch).toBe(2);
    expect(rotated.members.get(bob.userId)).toMatchObject(was);
    expect(t.keyring.pins.get(bob.userId)).toMatchObject({ ...now, previous: [was] });
    // Sealed to the old box key that chain names: Bob reads it with his
    // previous keys, and the first vault's with his new ones.
    const asBob = await loadVaultKeys(bob.api, bob, second, t.bob.ring.pinFor(second));
    expect(asBob.awaitingRekey).toBe(true);
    expect(asBob.epochs.get(2)).toEqual(rotated.epochs.get(2));
    const inFirst = await loadVaultKeys(bob.api, bob, t.vaultId, t.bob.ring.pinFor(t.vaultId));
    expect(inFirst.awaitingRekey).toBe(false);
    expect(inFirst.epochs.get(2)).toEqual(first.epochs.get(2));

    // Once: later rotations of the first vault, here or on another owner
    // device reading the advanced pin, raise no notice.
    const again: KeyNotice[] = [];
    await rotateEpoch(owner.api, owner, t.keyring, first, again);
    const phone = await newDevice(t.user, "Owner phone");
    const phoneRing = await Keyring.load(phone.account.api, phone.account);
    await rotateEpoch(phone.account.api, phone.account, phoneRing, await memberKeys(phone, phoneRing, t.vaultId), again);
    expect(again).toEqual([]);
  });

  it("two rekeys in a row move the pin once and keep the keys between", async () => {
    const { t, owner, bob, was } = await rekeyedInOne();
    const middle = memberOf(bob);
    await bob.replaceKeys("bob's new password", "bob's newest password");
    const entry = rekeyRecord(await headRecord(owner.api, t.vaultId), middle, memberOf(bob), "reader", bob.keys, owner.keys);
    await owner.api.appendMembership(t.vaultId, entry);

    const notices: KeyNotice[] = [];
    await rotateEpoch(owner.api, owner, t.keyring, await t.ownerKeys(), notices);
    const now = memberKeysOf(bob);
    expect(notices).toEqual([{ userId: bob.userId, old: was, new: now, at: expect.any(Number) }]);
    const between = { boxPublic: middle.boxPublic, signPublic: middle.signPublic };
    expect(t.keyring.pins.get(bob.userId)).toMatchObject({ ...now, via: "chain", previous: [was, between] });
  });

  it("a pin moved forward goes back when its save fails, and the notice comes again", async () => {
    const { t, owner, bob, was, now } = await rekeyedInOne();
    let failing = true;
    const flaky = hostile(owner.api, {
      intercept: (method, path) =>
        failing && method === "PUT" && path === "/me/keyring"
          ? new Response(JSON.stringify({ error: "internal" }), { status: 500, headers: { "Content-Type": "application/json" } })
          : undefined,
    });
    const ring = await Keyring.load(flaky, owner);
    const notices: KeyNotice[] = [];
    await expect(rotateEpoch(owner.api, owner, ring, await t.ownerKeys(), notices)).rejects.toBeInstanceOf(SyncApiError);
    expect(notices).toEqual([]);
    expect(ring.pins.get(bob.userId)).toEqual(t.keyring.pins.get(bob.userId));
    expect(ring.pins.get(bob.userId)).toMatchObject(was);
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);

    failing = false;
    await rotateEpoch(owner.api, owner, ring, await t.ownerKeys(), notices);
    expect(notices).toEqual([{ userId: bob.userId, old: was, new: now, at: expect.any(Number) }]);
    expect((await Keyring.load(owner.api, owner)).pins.get(bob.userId)).toMatchObject({ ...now, previous: [was] });
  });

  it("a notice is kept when the check after its save throws", async () => {
    const { t, owner, bob, was, now } = await rekeyedInOne();
    // Another owner device holds other keys for Alice, saved after this
    // keyring was loaded: the merge brings them in.
    const phone = await Keyring.load(owner.api, owner);
    pinOther(phone, t.alice.userId, { boxPublic: randomBytes(32), signPublic: randomBytes(32) });
    await phone.save();
    const notices: KeyNotice[] = [];
    const refused = rotateEpoch(owner.api, owner, t.keyring, await t.ownerKeys(), notices);
    await expect(refused).rejects.toMatchObject({ name: "KeyChangedError", userId: t.alice.userId });
    expect(notices).toEqual([{ userId: bob.userId, old: was, new: now, at: expect.any(Number) }]);
    expect((await Keyring.load(owner.api, owner)).pins.get(bob.userId)).toMatchObject({ ...now, previous: [was] });
  });

  it("an unrelated key change still throws KeyChangedError", async () => {
    // A rekey from keys other than the pinned ones.
    const { t, owner, bob, now } = await rekeyedInOne();
    const other = { boxPublic: randomBytes(32), signPublic: randomBytes(32) };
    pinOther(t.keyring, bob.userId, other);
    const notices: KeyNotice[] = [];
    const refused = rotateEpoch(owner.api, owner, t.keyring, await t.ownerKeys(), notices);
    await expect(refused).rejects.toBeInstanceOf(KeyChangedError);
    await expect(refused).rejects.toMatchObject({ userId: bob.userId, keys: now });
    expect(notices).toEqual([]);
    expect(t.keyring.pins.get(bob.userId)).toMatchObject(other);
    expect(t.keyring.pins.get(bob.userId)!.previous).toBeUndefined();
    expect(await epochRecords(owner.api, t.vaultId)).toHaveLength(1);

    // New keys without a rekey: removed, then added again with them.
    const u = await team();
    const owner2 = u.owner.account;
    const alice = u.alice.d.account;
    const was = memberKeysOf(alice);
    await alice.replaceKeys("engine test password", "alice's new password");
    const after = await removeMember(owner2.api, owner2, u.keyring, await u.ownerKeys(), alice.userId, []);
    await addMember(owner2, u.vaultId, after.epochs, alice, "editor");
    const changed = rotateEpoch(owner2.api, owner2, u.keyring, await u.ownerKeys(), []);
    await expect(changed).rejects.toBeInstanceOf(KeyChangedError);
    await expect(changed).rejects.toMatchObject({ userId: alice.userId, keys: memberKeysOf(alice) });
    expect(u.keyring.pins.get(alice.userId)).toMatchObject(was);
    expect(u.keyring.pins.get(alice.userId)!.previous).toBeUndefined();
  });

  it("an own vault waiting for its own rekey keeps the old key's pin and loads", async () => {
    const { owner, user, vaultId, keyring } = await ownerVault();
    await owner.engine?.stop();
    owner.engine = null;
    await verifyListedVaults(owner.account.api, owner.account, keyring);
    const oldPin = self(owner.account);
    expect(keyring.pinFor(vaultId)).toEqual(oldPin);

    await owner.account.replaceKeys(user.password, "the owner's new password");
    // The keyring, saved under the old keys, opens and keeps the pin.
    const ring = await Keyring.load(owner.account.api, owner.account);
    expect(ring.pinFor(vaultId)).toEqual(oldPin);
    const listed = (await verifyListedVaults(owner.account.api, owner.account, ring)).find((v) => v.summary.id === vaultId)!;
    expect(listed.keys).toMatchObject({ role: "owner", awaitingRekey: true });
    expect(ring.pinFor(vaultId)).toEqual(oldPin);
    const { keys } = await loadEngineKeys(owner.account.api, owner.account, vaultId, ring, undefined, []);
    expect(keys).toMatchObject({ role: "owner", awaitingRekey: true });
    expect((await Keyring.load(owner.account.api, owner.account)).pinFor(vaultId)).toEqual(oldPin);
  });
});
