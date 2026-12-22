import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { b64u, canonicalJson, newAccount, randomBytes, seal, sha256, sign } from "../src/crypto";
import type { KeysResponse } from "../src/protocol";
import { EPOCH_DOMAIN, MEMBERSHIP_DOMAIN } from "../src/records";
import { createRemoteVault, decryptVaultName, loadVaultKeys, TrustError } from "../src/vault-keys";
import { MemorySyncState } from "../src/state";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
let account: SyncAccount;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

beforeAll(async () => {
  server = await startServer();
  ({ account } = await SyncAccount.signUp(new SyncApi(server.url), "owner@example.com", "owner pw", server.setupCode, {
    name: "Laptop",
    platform: "linux",
  }));
});
afterAll(() => server.stop());

/** An API whose /keys answers are rewritten by `edit`. */
async function tamperedAccount(edit: (k: KeysResponse) => Promise<void> | void): Promise<SyncAccount> {
  const f: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!/\/keys$/.test(String(input))) return res;
    const body = (await res.json()) as KeysResponse;
    await edit(body);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return SyncAccount.logIn(new SyncApi(server.url, f), "owner@example.com", "owner pw", { name: "x", platform: "linux" });
}

describe("vault keys", () => {
  it("creates and reloads keys", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "My Notes");
    expect(keys.ownerId).toBe(account.userId);
    expect(keys.currentEpoch).toBe(1);
    expect(keys.members.get(account.userId)?.role).toBe("owner");
    const phone = await SyncAccount.logIn(new SyncApi(server.url), "owner@example.com", "owner pw", { name: "Phone", platform: "android" });
    const loaded = await loadVaultKeys(phone.api, phone, vaultId);
    expect(hex(loaded.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    expect(loaded.membershipVersion).toBe(1);
    const list = await phone.api.vaults();
    expect(decryptVaultName(loaded, list.find((v) => v.id === vaultId)!.encName)).toBe("My Notes");
  });

  it("rejects an epoch not signed by the owner", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Epochs");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      const e = k.epochs[0]!;
      e.record = { ...e.record, members: [...e.record.members, "mallory-user-id-000000"] };
      e.signature = b64u(sign(EPOCH_DOMAIN, e.record, mallory.signPrivate));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects a broken membership chain", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Chain");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      k.membership[0]!.record = { ...k.membership[0]!.record, signPublic: b64u(mallory.signPublic) };
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
    const gap = await tamperedAccount((k) => {
      k.membership[0]!.version = 2;
    });
    await expect(loadVaultKeys(gap.api, gap, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects a vault whose owner the server replaced", async () => {
    // A forged genesis for another "owner" that then adds the real user with
    // their real keys, plus a new epoch whose key the server knows.
    const { vaultId } = await createRemoteVault(account.api, account, "Hijack");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      const genesis = { vaultId, version: 1, prev: null, op: "create" as const, userId: "mallory-user-id-000000", role: "owner" as const, boxPublic: b64u(mallory.boxPublic), signPublic: b64u(mallory.signPublic) };
      const prevHash = b64u(sha256(new TextEncoder().encode(`tessera-membership-v1\n${canonicalJson(genesis)}`)));
      const add = { vaultId, version: 2, prev: prevHash, op: "add" as const, userId: account.userId, role: "editor" as const, boxPublic: b64u(account.keys.boxPublic), signPublic: b64u(account.keys.signPublic) };
      k.membership = [
        { version: 1, record: genesis, signature: b64u(sign(MEMBERSHIP_DOMAIN, genesis, mallory.signPrivate)) },
        { version: 2, record: add, signature: b64u(sign(MEMBERSHIP_DOMAIN, add, mallory.signPrivate)) },
      ];
      for (const e of k.epochs) e.signature = b64u(sign(EPOCH_DOMAIN, e.record, mallory.signPrivate));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects an envelope the owner did not sign for", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Envelope");
    const bad = await tamperedAccount((k) => {
      k.envelopes[0]!.sealed = b64u(seal(randomBytes(32), account.keys.boxPublic));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
    expect(sha256).toBeDefined();
  });
});

describe("MemorySyncState", () => {
  it("saves and loads a copy", async () => {
    const st = new MemorySyncState();
    expect(await st.load("v")).toBeNull();
    const s = { vaultId: "v", serverUrl: "http://x", cursor: 3, files: { f: { path: "a.md", version: 1, sha256: "h", kind: "file" as const } }, pending: [] };
    await st.save(s);
    s.cursor = 9;
    expect((await st.load("v"))!.cursor).toBe(3);
  });
});
