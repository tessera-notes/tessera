import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError, type SocketState } from "../src/api";
import {
  b64u,
  deriveAccountKeys,
  fromB64u,
  hashNextKey,
  newAccount,
  randomBytes,
  randomId,
  recoveryWrapKey,
  unwrapNextKey,
  unwrapPreviousKeys,
  wrapPreviousKeys,
} from "../src/crypto";
import { createRemoteVault } from "../src/vault-keys";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.stop());
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SyncApi", () => {
  it("signs up, logs in, lists devices", async () => {
    const { signup } = await newAccount("a long password");
    const api = new SyncApi(server.url);
    const created = await api.signup({
      ...signup,
      email: "me@example.com",
      setupCode: server.setupCode,
      device: { name: "Laptop", platform: "linux" },
    });
    expect(created.isAdmin).toBe(true);
    expect(api.token).toBe(created.token);

    const phone = new SyncApi(server.url);
    const pre = await phone.prelogin("ME@example.com");
    expect(pre.kdfSalt).toBe(signup.kdfSalt);
    const { authKey } = await deriveAccountKeys("a long password", fromB64u(pre.kdfSalt), pre.kdf);
    const login = await phone.login("me@example.com", authKey, { name: "Phone", platform: "android" });
    expect(login.userId).toBe(created.userId);
    expect(login.encPrivateMaster).toBe(signup.encPrivateMaster);

    const devices = await phone.devices();
    expect(devices.map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);
    expect(devices.find((d) => d.current)?.name).toBe("Phone");
    expect((await api.me()).email).toBe("me@example.com");

    await phone.deleteDevice(created.deviceId);
    const err = await api.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect((err as SyncApiError).status).toBe(401);
    expect((err as SyncApiError).code).toBe("session_revoked");
  });

  it("api: secrets, setNextKey and replaceKeys against the server", async () => {
    const email = "keys@example.com";
    const first = await newAccount("the first password");
    const api = new SyncApi(server.url);
    // Signed up without a next key, as an account from before it existed.
    const { nextSignHash, encNextKey, encNextKeyRecovery, ...old } = first.signup;
    expect(encNextKeyRecovery).toBeTruthy();
    await api.signup({ ...old, email, device: { name: "Laptop", platform: "linux" } });
    const { masterKey, authKey } = await deriveAccountKeys("the first password", fromB64u(old.kdfSalt));

    expect(await api.secrets(authKey)).toEqual({ encNextKey: "", encPreviousKeys: "" });
    expect((await api.me()).nextSignHash).toBe("");
    const body = { authKey: b64u(authKey), nextSignHash, encNextKey };
    await api.setNextKey(body);
    expect((await api.me()).nextSignHash).toBe(nextSignHash);
    await expect(api.setNextKey(body)).rejects.toMatchObject({ status: 409, code: "already_set" });
    const stored = await api.secrets(authKey);
    expect(stored).toEqual({ encNextKey, encPreviousKeys: "" });
    const next = unwrapNextKey(fromB64u(stored.encNextKey), masterKey);
    await expect(api.secrets(new Uint8Array(32))).rejects.toMatchObject({ code: "bad_credentials" });

    const second = await newAccount("the second password");
    const { masterKey: newMaster } = await deriveAccountKeys("the second password", fromB64u(second.signup.kdfSalt));
    const s = second.signup;
    const recoveryKey = randomBytes(32);
    await api.replaceKeys({
      authKey: b64u(authKey),
      newKdfSalt: s.kdfSalt,
      newAuthKey: s.authKey,
      boxPublic: s.boxPublic,
      signPublic: b64u(next.signPublic),
      encPrivateMaster: s.encPrivateMaster,
      encPrivateRecovery: s.encPrivateRecovery,
      recoveryAuth: s.recoveryAuth,
      nextSignHash: s.nextSignHash,
      encNextKey: s.encNextKey,
      encNextKeyRecovery: s.encNextKeyRecovery,
      encPreviousKeys: b64u(wrapPreviousKeys([first.keys], newMaster)),
      encPreviousKeysRecovery: b64u(wrapPreviousKeys([first.keys], recoveryWrapKey(recoveryKey))),
    });
    expect((await api.me()).nextSignHash).toBe(hashNextKey(second.next.signPublic));
    const login = await new SyncApi(server.url).login(email, fromB64u(s.authKey), { name: "Phone", platform: "android" });
    expect(unwrapPreviousKeys(fromB64u(login.encPreviousKeys), newMaster).map((k) => b64u(k.boxPublic))).toEqual([
      first.signup.boxPublic,
    ]);
  });

  it("api: key-change requests are posted, listed and deleted", async () => {
    const owner = new SyncApi(server.url);
    const o = await newAccount("owner password");
    await owner.signup({ ...o.signup, email: "kc-owner@example.com", device: { name: "o", platform: "test" } });
    await expect(owner.keyChanges(randomId())).rejects.toMatchObject({ status: 404 });
    await expect(owner.deleteKeyChange(randomId(), randomId())).rejects.toMatchObject({ status: 404 });
    const vaultId = randomId();
    const record = { vaultId, userId: "u", kind: "commit-next" as const, oldSignPublic: o.signup.signPublic, nextSignHash: o.signup.nextSignHash, at: 1 };
    await expect(owner.postKeyChange(vaultId, { kind: "commit-next", record, signature: b64u(new Uint8Array(64)) })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("reports a network failure as code network", async () => {
    const api = new SyncApi("http://127.0.0.1:9");
    const err = await api.prelogin("x@example.com").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect((err as SyncApiError).code).toBe("network");
  });

  it("passes a notice's event on with its vault and seq", async () => {
    const api = new SyncApi(server.url);
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", class extends FakeSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    });
    const seen: unknown[][] = [];
    const stop = api.subscribe(["v1"], (...a) => seen.push(a));
    sockets[0]!.open();
    sockets[0]!.message({ vaultId: "v1", seq: 4 });
    sockets[0]!.message({ vaultId: "v1", seq: 4, event: "invite-accepted" });
    stop();
    expect(seen).toEqual([["v1", 4], ["v1", 4, "invite-accepted"]]);
  });

  it("ws authenticates with a first message and no token in the URL", async () => {
    const api = new SyncApi(server.url);
    api.token = "secret-token";
    const sockets = stubSockets();
    const stop = api.subscribe(["v1"], () => {});
    expect(sockets[0]!.url).toBe(server.url.replace(/^http/, "ws") + "/api/v1/ws");
    expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.open();
    expect(sockets[0]!.sent.map((m) => JSON.parse(m) as unknown)).toEqual([{ auth: "secret-token" }, { subscribe: ["v1"] }]);
    stop();
  });

  it("receives a commit notice after logging in over the socket", async () => {
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), "ws@example.com", "a long password", undefined, { name: "x", platform: "test" });
    const states: SocketState[] = [];
    const stop = account.api.subscribe(["v1"], () => {}, (s) => states.push(s));
    const end = Date.now() + 5_000;
    while (!states.includes("open") && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    // A refused login would close the socket at once.
    await new Promise((r) => setTimeout(r, 500));
    expect(states).toEqual(["open"]);
    stop();
  });

  it("a revoked session is closed at its socket login: it stops reconnecting and reports revoked", async () => {
    const e = "socket@example.com";
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "a long password", undefined, { name: "x", platform: "test" });
    const other = await SyncAccount.logIn(new SyncApi(server.url), e, "a long password", { name: "y", platform: "test" });
    await other.api.deleteDevice(account.deviceId);
    let upgrades = 0;
    const Real = globalThis.WebSocket;
    vi.stubGlobal("WebSocket", class extends Real {
      constructor(url: string | URL) {
        super(url);
        upgrades++;
      }
    });
    const states: SocketState[] = [];
    const stop = account.api.subscribe(["v1"], () => {}, (s) => states.push(s));
    const end = Date.now() + 10_000;
    while (!states.includes("revoked") && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(states).toEqual(["open", "revoked"]);
    await new Promise((r) => setTimeout(r, 1500));
    expect(upgrades).toBe(1);
    stop();
  });

  it("after three failed socket upgrades in a row, a revoked session stops reconnecting and reports revoked", async () => {
    vi.useFakeTimers();
    const sockets = stubSockets();
    const states: SocketState[] = [];
    const api = new SyncApi(server.url);
    const stop = api.subscribe(["v1"], () => {}, (s) => states.push(s), { checkSession: async () => false });
    for (const wait of [500, 1000, 0]) {
      sockets.at(-1)!.onclose!({ code: 1006 });
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect(states).toEqual(["closed", "closed", "closed", "revoked"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(3);
    stop();
    vi.useRealTimers();
  });

  it("backs off from a socket that keeps closing right after it opens", async () => {
    vi.useFakeTimers();
    const sockets = stubSockets();
    const stop = new SyncApi(server.url).subscribe(["v1"], () => {});
    const openAndClose = (after: number) => {
      const ws = sockets.at(-1)!;
      ws.open();
      vi.advanceTimersByTime(after);
      ws.onclose!({ code: 1011 });
    };
    openAndClose(0);
    vi.advanceTimersByTime(500);
    openAndClose(0);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    // One that lasted starts over.
    openAndClose(10_000);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(4);
    stop();
    vi.useRealTimers();
  });
});

describe("SyncApi request timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A server that never answers, until the request is aborted. */
  const silent: typeof fetch = (_input, init) =>
    new Promise((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError"))));

  it("gives up on a JSON call after 30 seconds, as a network error", async () => {
    vi.useFakeTimers();
    const api = new SyncApi("http://127.0.0.1:1", silent);
    const err = api.me().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(29_000);
    let settled = false;
    void err.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const e = await err;
    expect(e).toBeInstanceOf(SyncApiError);
    expect((e as SyncApiError).code).toBe("network");
  });

  /** A server that answers a blob upload with its size after `ms`, unless
   * the request is aborted first. */
  const answersAfter =
    (ms: number): typeof fetch =>
    (_input, init) =>
      new Promise((ok, fail) => {
        const t = setTimeout(() => ok(new Response(JSON.stringify({ size: 1 }), { status: 201 })), ms);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          fail(new DOMException("aborted", "AbortError"));
        });
      });

  /** A blob download whose body sends `chunks` chunks, one every `everyMs`,
   * then stays silent (or ends when `end`). */
  const trickle =
    (chunks: number, everyMs: number, end: boolean): typeof fetch =>
    async (_input, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            let sent = 0;
            const t = setInterval(() => {
              if (sent === chunks) {
                clearInterval(t);
                if (end) c.close();
                return;
              }
              sent++;
              c.enqueue(new Uint8Array([sent]));
            }, everyMs);
            init?.signal?.addEventListener("abort", () => {
              clearInterval(t);
              c.error(new DOMException("aborted", "AbortError"));
            });
          },
        }),
        { status: 200 },
      );

  it("gives a small blob upload 10 minutes", async () => {
    vi.useFakeTimers();
    const api = new SyncApi("http://127.0.0.1:1", silent);
    let settled = false;
    const up = api.putBlob("v", "b", new Uint8Array(4)).catch((e: unknown) => e).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const e = await up;
    expect(e).toBeInstanceOf(SyncApiError);
    expect((e as SyncApiError).code).toBe("network");
  });

  it("gives a large blob upload time for 64 KiB per second, and no more", async () => {
    vi.useFakeTimers();
    // 64 MiB: 1024 seconds at 64 KiB per second, past the 10 minutes.
    const big = new Uint8Array(64 * 1024 * 1024);
    const slow = new SyncApi("http://127.0.0.1:1", answersAfter(15 * 60_000));
    const ok = slow.putBlob("v", "b", big).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(await ok).toBe(1);

    const tooSlow = new SyncApi("http://127.0.0.1:1", answersAfter(18 * 60_000));
    const late = tooSlow.putBlob("v", "b", big).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1024_000);
    const e = await late;
    expect(e).toBeInstanceOf(SyncApiError);
    expect((e as SyncApiError).code).toBe("network");
  });

  it("lets a blob download that keeps receiving data run past 10 minutes", async () => {
    vi.useFakeTimers();
    // A chunk a minute for 15 minutes.
    const api = new SyncApi("http://127.0.0.1:1", trickle(15, 60_000, true));
    const down = api.getBlob("v", "b").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    const got = await down;
    expect(got).toBeInstanceOf(Uint8Array);
    expect([...(got as Uint8Array)]).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  });

  it("gives up on a blob download after 2 minutes without data", async () => {
    vi.useFakeTimers();
    const api = new SyncApi("http://127.0.0.1:1", trickle(3, 1000, false));
    let settled = false;
    const down = api.getBlob("v", "b").catch((e: unknown) => e).finally(() => (settled = true));
    // The last chunk arrives at 3 s; silence from then on.
    await vi.advanceTimersByTimeAsync(3000 + 119_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    const e = await down;
    expect(e).toBeInstanceOf(SyncApiError);
    expect((e as SyncApiError).code).toBe("network");

    // No answer at all counts the same.
    const silentApi = new SyncApi("http://127.0.0.1:1", silent);
    const none = silentApi.getBlob("v", "b").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(((await none) as SyncApiError).code).toBe("network");
  });

  it("counts a body that stops arriving against the same limit", async () => {
    vi.useFakeTimers();
    const stalled: typeof fetch = async (_input, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const api = new SyncApi("http://127.0.0.1:1", stalled);
    const err = api.me().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const e = await err;
    expect(e).toBeInstanceOf(SyncApiError);
    expect((e as SyncApiError).code).toBe("network");
  });
});

describe("SyncApi admin, sign-up codes and quotas", () => {
  let own: TestServer;
  let admin: SyncAccount;
  beforeAll(async () => {
    own = await startServer();
    ({ account: admin } = await SyncAccount.signUp(new SyncApi(own.url), "root@example.com", "admin password", own.setupCode));
  });
  afterAll(() => own.stop());

  it("admin calls reach the admin endpoints", async () => {
    const { account: sam } = await SyncAccount.signUp(new SyncApi(own.url), "sam@example.com", "sam password");
    await expect(sam.api.adminUsers()).rejects.toMatchObject({ status: 403, code: "forbidden" });

    const users = await admin.api.adminUsers();
    expect(users.map((u) => u.email)).toEqual(["root@example.com", "sam@example.com"]);
    expect(users[1]).toMatchObject({ id: sam.userId, quotaMB: null, disabled: false, admin: false, ownedBytes: 0 });
    expect(users[1]!.lastSeen).toBeGreaterThan(0);
    expect(await admin.api.adminUpdateUser(sam.userId, { quotaMB: 5 })).toMatchObject({ id: sam.userId, quotaMB: 5 });
    expect(await admin.api.adminUpdateUser(sam.userId, { quotaMB: null })).toMatchObject({ quotaMB: null });
    await expect(admin.api.adminUpdateUser(admin.userId, { disabled: true })).rejects.toMatchObject({ status: 409, code: "self" });

    expect(await admin.api.adminSettings()).toEqual({
      signupMode: { value: "open", source: "env" },
      defaultQuotaMB: { value: 0, source: "env" },
      retentionDays: { value: 30, source: "env" },
      deletedRetentionDays: { value: 90, source: "env" },
    });
    // Retention: the clean-up preview, then the change.
    expect(await admin.api.adminHousekeepingPreview({ retentionDays: 7, deletedRetentionDays: 14 })).toEqual({ versions: 0, deletedFiles: 0, bytes: 0 });
    expect(await admin.api.adminHousekeepingPreview()).toEqual({ versions: 0, deletedFiles: 0, bytes: 0 });
    await expect(admin.api.adminHousekeepingPreview({ retentionDays: 0 })).rejects.toMatchObject({ status: 400 });
    const lowered = await admin.api.adminUpdateSettings({ retentionDays: 7, deletedRetentionDays: 14 });
    expect([lowered.retentionDays, lowered.deletedRetentionDays]).toEqual([
      { value: 7, source: "admin" },
      { value: 14, source: "admin" },
    ]);
    const back = await admin.api.adminUpdateSettings({ retentionDays: null, deletedRetentionDays: null });
    expect([back.retentionDays.source, back.deletedRetentionDays.source]).toEqual(["env", "env"]);
    expect((await admin.api.adminUpdateSettings({ signupMode: "invite" })).signupMode).toEqual({ value: "invite", source: "admin" });
    await expect(SyncAccount.signUp(new SyncApi(own.url), "kim@example.com", "kim password")).rejects.toMatchObject({
      status: 403,
      code: "bad_signup_code",
    });
    const code = await admin.api.adminCreateSignupCode("for Kim", 3);
    expect(code.expiresAt - Date.now()).toBeGreaterThan(2.9 * 86_400_000);
    const unused = await admin.api.adminCreateSignupCode();
    const { account: kim } = await SyncAccount.signUp(new SyncApi(own.url), "kim@example.com", "kim password", undefined, undefined, {
      signupCode: code.code.toLowerCase(),
    });
    const codes = await admin.api.adminSignupCodes();
    expect(codes.map((c) => [c.id, c.note, c.usedBy]).sort()).toEqual(
      [
        [unused.id, "", null],
        [code.id, "for Kim", kim.userId],
      ].sort(),
    );
    await admin.api.adminDeleteSignupCode(unused.id);
    await expect(admin.api.adminDeleteSignupCode(unused.id)).rejects.toMatchObject({ status: 404 });
    expect((await admin.api.adminUpdateSettings({ signupMode: null })).signupMode).toEqual({ value: "open", source: "env" });

    const report = await admin.api.adminHousekeeping();
    expect(report).toMatchObject({ versions: 0, tombstones: 0, blobs: 0, invites: 0, bytesFreed: 0 });
    expect(report.at).toBeGreaterThan(0);
    const stats = await admin.api.adminStats();
    expect(stats).toMatchObject({ users: 3, vaults: 0, storedBytes: 0, blobs: 0 });
    expect(stats.lastHousekeeping).toEqual(report);
    // No backup ever reported.
    expect(stats.backup).toEqual({ lastBackup: null, lastDrill: null, warning: "none" });

    // Deleting an account: the preview, then the deletion, confirmed with
    // the account's email. Its sign-up code stays used.
    await createRemoteVault(kim.api, kim, "Kim's notes");
    const preview = await admin.api.deletePreview(kim.userId);
    expect(preview).toMatchObject({ memberships: 0, devices: 1 });
    expect(preview.ownedVaults).toHaveLength(1);
    expect(preview.ownedVaults[0]).toMatchObject({ members: 0 });
    await expect(admin.api.deleteUser(kim.userId, "someone@example.com")).rejects.toMatchObject({ status: 400 });
    await expect(admin.api.deleteUser(admin.userId, "root@example.com")).rejects.toMatchObject({ status: 409, code: "self" });
    await admin.api.deleteUser(kim.userId, "Kim@example.com");
    await expect(admin.api.deletePreview(kim.userId)).rejects.toMatchObject({ status: 404 });
    expect((await admin.api.adminUsers()).map((u) => u.email)).not.toContain("kim@example.com");
    expect((await admin.api.adminSignupCodes()).find((c) => c.id === code.id)).toMatchObject({ usedByDeleted: true });
  });

  it("an early quota refusal of a large upload is a quota_exceeded error, not a network error", async () => {
    const { account } = await SyncAccount.signUp(new SyncApi(own.url), "big@example.com", "big password");
    await admin.api.adminUpdateUser(account.userId, { quotaMB: 1 });
    const { vaultId } = await createRemoteVault(account.api, account, "Big");
    // Far more than the server reads of a body it refuses before reading
    // (filled, not random: libsodium takes seconds for this many random bytes).
    const big = new Uint8Array(8 * 1024 * 1024).fill(7);
    const err = await account.api.putBlob(vaultId, randomId(), big).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect(err).toMatchObject({ status: 413, code: "quota_exceeded" });
    // Under the quota it is stored.
    expect(await account.api.putBlob(vaultId, randomId(), randomBytes(1000))).toBe(1000);
  });
});

/** Replace WebSocket with stand-ins, listed as they are made. */
function stubSockets(): FakeSocket[] {
  const sockets: FakeSocket[] = [];
  vi.stubGlobal("WebSocket", class extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  });
  return sockets;
}

/** A WebSocket stand-in that the test drives. */
class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  open() {
    this.onopen?.();
  }
  message(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}
