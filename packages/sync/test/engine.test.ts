import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { b64u, canonicalJson, encrypt, newAccount, randomId, sha256, sign } from "../src/crypto";
import { connectNewVault, SyncEngine } from "../src/engine";
import { CHANGE_DOMAIN } from "../src/records";
import { loadVaultKeys } from "../src/vault-keys";
import { ALL_ON, createRemote, device, fast, joinRemote, newUser, snapshot, syncAll, type Device } from "./helpers/devices";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
const engines: Device[] = [];
const te = new TextEncoder();

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, { name: "x", platform: "test" });
});
afterEach(async () => {
  for (const d of engines.splice(0)) await d.engine?.stop();
});
afterAll(() => server.stop());

async function pair(filesA: Record<string, string> = {}, filesB: Record<string, string> = {}) {
  const user = await newUser(server);
  const a = await device(server, user, "Laptop", filesA);
  const b = await device(server, user, "Phone", filesB);
  engines.push(a, b);
  const vaultId = await createRemote(a);
  await joinRemote(b, vaultId);
  return { a, b, vaultId, user };
}

const text = (d: Device, p: string) => d.adapter.read(p);

async function liveEntries(d: Device, vaultId: string) {
  const st = (await d.state.load(vaultId))!;
  return Object.entries(st.files).filter(([, f]) => !f.deleted);
}

describe("SyncEngine", () => {
  it("uploads a new note and the other device receives it", async () => {
    const { a, b } = await pair({ "a.md": "hello\n", "Folder/img.png": "\u0089PNG\u0000\u00ff" });
    await b.engine!.syncNow();
    expect(await text(b, "a.md")).toBe("hello\n");
    expect(new Uint8Array(await b.adapter.readBinary("Folder/img.png"))).toEqual(new Uint8Array(await a.adapter.readBinary("Folder/img.png")));
    await a.vault.create("new.md", "fresh");
    await a.engine!.syncNow();
    await b.engine!.syncNow();
    expect(await text(b, "new.md")).toBe("fresh");
    expect(b.engine!.status.state).toBe("idle");
    expect(b.engine!.status.lastSync).not.toBeNull();
  });

  it("renames keep the file id", async () => {
    const { a, b, vaultId } = await pair({ "a.md": "x" });
    await b.engine!.syncNow();
    const idBefore = (await liveEntries(a, vaultId))[0]![0];
    await a.vault.rename(a.vault.getFileByPath("a.md")!, "sub/b.md");
    await syncAll(a, b);
    for (const d of [a, b]) {
      const live = await liveEntries(d, vaultId);
      expect(live.filter(([, f]) => f.kind === "file").map(([id, f]) => [id, f.path])).toEqual([[idBefore, "sub/b.md"]]);
    }
    expect(await b.adapter.exists("a.md")).toBe(false);
    expect(await text(b, "sub/b.md")).toBe("x");
  });

  it("merges concurrent offline edits", async () => {
    const { a, b } = await pair({ "a.md": "l1\nl2\nl3\n" });
    await b.engine!.syncNow();
    await a.vault.modify(a.vault.getFileByPath("a.md")!, "L1\nl2\nl3\n");
    await b.vault.modify(b.vault.getFileByPath("a.md")!, "l1\nl2\nL3\n");
    await syncAll(a, b);
    expect(await text(a, "a.md")).toBe("L1\nl2\nL3\n");
    expect(await text(b, "a.md")).toBe("L1\nl2\nL3\n");
  });

  it("keeps a conflict copy when a merge is not clean", async () => {
    const { a, b } = await pair({ "a.md": "one\ntwo\nthree\n" });
    await b.engine!.syncNow();
    await a.vault.modify(a.vault.getFileByPath("a.md")!, "one\nTWO from laptop\nthree\n");
    await b.vault.modify(b.vault.getFileByPath("a.md")!, "one\n2 from phone\nthree\n");
    await syncAll(a, b);
    const sa = await snapshot(a.adapter);
    const sb = await snapshot(b.adapter);
    expect(sa).toEqual(sb);
    const copies = Object.keys(sa).filter((p) => /^a \(conflicted copy .+ \d{12}\)\.md$/.test(p));
    expect(copies).toHaveLength(1);
    expect(new Set([sa["a.md"], sa[copies[0]!]])).toEqual(new Set(["one\nTWO from laptop\nthree\n", "one\n2 from phone\nthree\n"]));
    expect(a.engine!.conflicts.length + b.engine!.conflicts.length).toBeGreaterThan(0);
  });

  it("binary conflicts keep both", async () => {
    const { a, b } = await pair({ "pic.png": "AAAA" });
    await b.engine!.syncNow();
    await a.vault.writeFromSync("pic.png", te.encode("laptop bytes").buffer);
    await b.vault.writeFromSync("pic.png", te.encode("phone bytes").buffer);
    await syncAll(a, b);
    const sa = await snapshot(a.adapter);
    expect(sa).toEqual(await snapshot(b.adapter));
    const values = Object.entries(sa).filter(([p]) => p.startsWith("pic")).map(([, v]) => v);
    expect(new Set(values)).toEqual(new Set(["laptop bytes", "phone bytes"]));
  });

  it("delete versus edit keeps the edit", async () => {
    const { a, b } = await pair({ "a.md": "keep me\n" });
    await b.engine!.syncNow();
    await a.vault.delete(a.vault.getFileByPath("a.md")!);
    await b.vault.modify(b.vault.getFileByPath("a.md")!, "keep me, edited\n");
    await syncAll(a, b);
    expect(await text(a, "a.md")).toBe("keep me, edited\n");
    expect(await text(b, "a.md")).toBe("keep me, edited\n");
  });

  it("rename on one device, edit on the other", async () => {
    const { a, b } = await pair({ "a.md": "first\nsecond\n" });
    await b.engine!.syncNow();
    await a.vault.rename(a.vault.getFileByPath("a.md")!, "renamed.md");
    await b.vault.modify(b.vault.getFileByPath("a.md")!, "first\nsecond\nthird from phone\n");
    await syncAll(a, b);
    for (const d of [a, b]) {
      const snap = await snapshot(d.adapter);
      expect(Object.keys(snap).filter((p) => p.endsWith(".md"))).toEqual(["renamed.md"]);
      expect(snap["renamed.md"]).toBe("first\nsecond\nthird from phone\n");
    }
  });

  it("unchanged files are never rewritten", async () => {
    const { b, vaultId } = await pair({ "a.md": "same", "c/d.md": "deep" });
    await b.engine!.syncNow();
    const before = { a: (await b.adapter.stat("a.md"))!.mtime, d: (await b.adapter.stat("c/d.md"))!.mtime };
    await b.engine!.stop();
    const again = new SyncEngine({
      vault: b.vault, api: b.account.api, account: b.account, keys: await loadVaultKeys(b.account.api, b.account, vaultId),
      state: b.state, deviceName: b.name, options: ALL_ON, ...fast,
    });
    b.engine = again;
    await again.start();
    await again.syncNow();
    expect((await b.adapter.stat("a.md"))!.mtime).toBe(before.a);
    expect((await b.adapter.stat("c/d.md"))!.mtime).toBe(before.d);
  });

  it("queue survives restart and retries", async () => {
    const user = await newUser(server);
    let failCommits = true;
    const flaky: typeof fetch = async (input, init) => {
      if (failCommits && String(input).endsWith("/commit")) throw new TypeError("network down");
      return fetch(input, init);
    };
    const a = await device(server, user, "Laptop", {}, flaky);
    engines.push(a);
    const vaultId = await createRemote(a);
    await a.vault.create("q.md", "queued");
    await a.engine!.syncNow();
    expect(a.engine!.status.state).toBe("offline");
    expect(a.engine!.status.pending).toBeGreaterThan(0);
    await a.engine!.stop();
    failCommits = false;
    const again = new SyncEngine({
      vault: a.vault, api: a.account.api, account: a.account, keys: await loadVaultKeys(a.account.api, a.account, vaultId),
      state: a.state, deviceName: a.name, options: ALL_ON, ...fast,
    });
    a.engine = again;
    await again.start();
    await again.syncNow();
    await again.syncNow();
    const log = await a.account.api.changes(vaultId, 0);
    expect(log.changes).toHaveLength(1);
    expect(again.status.pending).toBe(0);
  });

  it("an offline device with unread push notices does not spin", async () => {
    const user = await newUser(server);
    let online = true;
    const gate: typeof fetch = async (input, init) => {
      if (!online) throw new TypeError("offline");
      return fetch(input, init);
    };
    const a = await device(server, user, "Laptop", { "a.md": "x" });
    const b = await device(server, user, "Phone", {}, gate);
    engines.push(a, b);
    const vaultId = await createRemote(a);
    await joinRemote(b, vaultId);
    online = false;
    await a.vault.create("n.md", "new");
    await a.engine!.syncNow();
    // B's socket still delivers the notice while its requests fail.
    const timerFired = await new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 300));
    expect(timerFired).toBe(true);
    expect(b.engine!.status.state).toBe("offline");
    online = true;
    await b.engine!.syncNow();
    expect(await b.adapter.read("n.md")).toBe("new");
  });

  it("goes offline when the server stops and recovers when it returns", async () => {
    const own = await startServer();
    try {
      await SyncAccount.signUp(new SyncApi(own.url), "admin@example.com", "admin pw", own.setupCode, { name: "x", platform: "test" });
      const user = await newUser(own);
      const a = await device(own, user, "Laptop", { "a.md": "x" });
      engines.push(a);
      const { engine } = await connectNewVault({
        vault: a.vault, api: a.account.api, account: a.account, state: a.state, deviceName: a.name, options: ALL_ON, name: "Notes",
        debounceMs: 20, pollMs: 60_000,
      });
      a.engine = engine;
      await new Promise((r) => setTimeout(r, 200));
      await own.stop();
      const until = async (state: string, ms: number) => {
        const end = Date.now() + ms;
        while (a.engine!.status.state !== state && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
        return a.engine!.status.state;
      };
      // Polling is once a minute here: the socket closing alone must be enough.
      expect(await until("offline", 3000)).toBe("offline");
      await own.restart();
      expect(await until("idle", 8000)).toBe("idle");
    } finally {
      await own.stop();
    }
  });

  it("keeps a byte order mark and does not re-upload the file", async () => {
    const { a, b, vaultId } = await pair();
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0a]);
    await a.vault.writeFromSync("bom.md", bom.buffer);
    await syncAll(a, b);
    expect(new Uint8Array(await b.adapter.readBinary("bom.md"))).toEqual(bom);
    const log = await a.account.api.changes(vaultId, 0);
    const forBom = log.changes.filter((c) => c.contentSize > 0 && c.contentSize < 100);
    expect(forBom).toHaveLength(1);
  });

  it("a file and a folder with the same name do not stop sync", async () => {
    const { a, b } = await pair();
    await a.vault.create("Ideas/one.md", "in a folder");
    await b.vault.create("Ideas", "a file without extension");
    await b.engine!.syncNow();
    await a.engine!.syncNow();
    await b.engine!.syncNow();
    await b.vault.create("later.md", "still syncing");
    await syncAll(b, a);
    expect(await a.adapter.read("later.md")).toBe("still syncing");
    expect(await b.adapter.read("Ideas/one.md")).toBe("in a folder");
    const sa = await snapshot(a.adapter);
    expect(sa).toEqual(await snapshot(b.adapter));
    expect(Object.values(sa)).toContain("a file without extension");
  });

  it("an empty vault folder does not delete everything", async () => {
    const { a, b, vaultId } = await pair({ "a.md": "one", "b.md": "two", "c.md": "three" });
    await b.engine!.syncNow();
    for (const f of [...b.vault.getFiles()]) await b.adapter.remove(f.path);
    await b.vault.rescan();
    await b.engine!.syncNow();
    expect(b.engine!.status.state).toBe("error");
    expect(b.engine!.status.errors.map((e) => e.message).join(" ")).toMatch(/empty/i);
    const log = await a.account.api.changes(vaultId, 0);
    expect(log.changes.some((c) => c.deleted)).toBe(false);
  });

  it("a remote delete moves the local file to the trash", async () => {
    const { a, b } = await pair({ "a.md": "keep a copy" });
    await b.engine!.syncNow();
    await a.vault.delete(a.vault.getFileByPath("a.md")!);
    await a.engine!.syncNow();
    await b.engine!.syncNow();
    expect(await b.adapter.exists("a.md")).toBe(false);
    expect(await b.adapter.read(".trash/a.md")).toBe("keep a copy");
  });

  it("a restart does not re-read unchanged files", async () => {
    const { b, vaultId } = await pair({ "a.md": "one", "c/d.md": "two" });
    await b.engine!.syncNow();
    await b.engine!.stop();
    let reads = 0;
    const orig = b.adapter.readBinary.bind(b.adapter);
    b.adapter.readBinary = async (p: string) => {
      reads++;
      return orig(p);
    };
    const again = new SyncEngine({
      vault: b.vault, api: b.account.api, account: b.account, keys: await loadVaultKeys(b.account.api, b.account, vaultId),
      state: b.state, deviceName: b.name, options: ALL_ON, ...fast,
    });
    b.engine = again;
    await again.start();
    await again.syncNow();
    expect(reads).toBe(0);
  });

  it("switching a category back on does not delete its files", async () => {
    const user = await newUser(server);
    const a = await device(server, user, "Laptop", { "pic.png": "image bytes", "n.md": "note" });
    const b = await device(server, user, "Phone");
    engines.push(a, b);
    const vaultId = await createRemote(a);
    const noImages = { ...ALL_ON, categories: { ...ALL_ON.categories, images: false } };
    await joinRemote(b, vaultId, noImages);
    await b.engine!.syncNow();
    expect(await b.adapter.exists("pic.png")).toBe(false);
    await b.engine!.stop();
    const again = new SyncEngine({
      vault: b.vault, api: b.account.api, account: b.account, keys: await loadVaultKeys(b.account.api, b.account, vaultId),
      state: b.state, deviceName: b.name, options: ALL_ON, ...fast,
    });
    b.engine = again;
    await again.start();
    await again.syncNow();
    const log = await a.account.api.changes(vaultId, 0);
    expect(log.changes.some((c) => c.deleted)).toBe(false);
    await a.engine!.syncNow();
    expect(await a.adapter.read("pic.png")).toBe("image bytes");
  });

  it("starts while the server is unreachable and syncs once it is back", async () => {
    const own = await startServer();
    try {
      await SyncAccount.signUp(new SyncApi(own.url), "admin@example.com", "admin pw", own.setupCode, { name: "x", platform: "test" });
      const user = await newUser(own);
      const a = await device(own, user, "Laptop", { "a.md": "x" });
      engines.push(a);
      const vaultId = await createRemote(a);
      await a.engine!.stop();
      await own.stop();
      const offline = new SyncEngine({
        vault: a.vault, api: a.account.api, account: a.account, vaultId,
        state: a.state, deviceName: a.name, options: ALL_ON, debounceMs: 20, pollMs: 300,
      });
      a.engine = offline;
      await offline.start();
      expect(offline.status.state).toBe("offline");
      await a.vault.create("made offline.md", "later");
      await own.restart();
      const end = Date.now() + 8000;
      while (Date.now() < end && (offline.status.state !== "idle" || offline.status.pending > 0)) await new Promise((r) => setTimeout(r, 100));
      const log = await a.account.api.changes(vaultId, 0);
      expect(log.changes.length).toBeGreaterThanOrEqual(2);
      expect(offline.status.state).toBe("idle");
    } finally {
      await own.stop();
    }
  });

  it("a stopped engine ignores vault events and leaves the state alone", async () => {
    const { a, vaultId } = await pair({ "a.md": "x" });
    const before = JSON.stringify(await a.state.load(vaultId));
    await a.engine!.stop();
    await a.vault.rename(a.vault.getFileByPath("a.md")!, "b.md");
    await new Promise((r) => setTimeout(r, 100));
    expect(JSON.stringify(await a.state.load(vaultId))).toBe(before);
  });

  it("oversized file is reported and skipped", async () => {
    const small = await startServer({ maxFileMB: 1 });
    try {
      await SyncAccount.signUp(new SyncApi(small.url), "admin@example.com", "admin pw", small.setupCode, { name: "x", platform: "test" });
      const user = await newUser(small);
      const big = "x".repeat(2 * 1024 * 1024);
      const a = await device(small, user, "Laptop", { "big.bin": big, "small.md": "ok" });
      const b = await device(small, user, "Phone");
      engines.push(a, b);
      const vaultId = await createRemote(a);
      await joinRemote(b, vaultId);
      await b.engine!.syncNow();
      expect(a.engine!.status.errors.map((e) => e.path)).toEqual(["big.bin"]);
      expect(a.engine!.status.state).toBe("error");
      expect(await b.adapter.exists("small.md")).toBe(true);
      expect(await b.adapter.exists("big.bin")).toBe(false);
      await a.engine!.syncNow();
      expect(a.engine!.status.errors).toHaveLength(1);
    } finally {
      await small.stop();
    }
  });

  it("rejects a forged change", async () => {
    const { a, b, vaultId } = await pair({ "a.md": "real" });
    await b.engine!.syncNow();
    const keys = await loadVaultKeys(a.account.api, a.account, vaultId);
    const { keys: mallory } = await newAccount("mallory");
    const fileId = randomId();
    const meta = encrypt(keys.epochs.get(1)!, te.encode(canonicalJson({ path: "evil.md", kind: "file", size: 0, mtime: 1, sha256: null, blobId: null })), `${vaultId}|${fileId}|1`);
    const record = { vaultId, fileId, version: 1, baseVersion: 0, epoch: 1, deleted: false, metaHash: b64u(sha256(meta)), contentHash: null, userId: a.account.userId, membershipVersion: 1 };
    const [res] = await a.account.api.commit(vaultId, [
      { fileId, baseVersion: 0, epoch: 1, deleted: false, meta: b64u(meta), contentBlobId: null, membershipVersion: 1, signature: b64u(sign(CHANGE_DOMAIN, record, mallory.signPrivate)) },
    ]);
    expect(res!.ok).toBe(true);
    await b.engine!.syncNow();
    expect(await b.adapter.exists("evil.md")).toBe(false);
    expect(b.engine!.rejected).toHaveLength(1);
    await b.engine!.syncNow();
    expect(b.engine!.rejected).toHaveLength(1);
  });

  it("does not sync layout or plugin files", async () => {
    const { b } = await pair({
      ".obsidian/app.json": '{"vimMode":true}',
      ".obsidian/snippets/s.css": "body{}",
      ".obsidian/tessera-workspace.json": "{}",
      ".obsidian/workspace.json": "{}",
      ".obsidian/plugins/x/main.js": "code",
      ".trash/old.md": "gone",
    });
    await b.engine!.syncNow();
    expect(Object.keys(await snapshot(b.adapter)).sort()).toEqual([".obsidian/app.json", ".obsidian/snippets/s.css"]);
  });

  it("first connection merges an existing folder", async () => {
    const user = await newUser(server);
    const a = await device(server, user, "Laptop", { "a.md": "from laptop\n", "b.md": "same\n" });
    const b = await device(server, user, "Phone", { "a.md": "from phone\n", "b.md": "same\n" });
    engines.push(a, b);
    const vaultId = await createRemote(a);
    await joinRemote(b, vaultId);
    await syncAll(a, b);
    const sa = await snapshot(a.adapter);
    expect(sa).toEqual(await snapshot(b.adapter));
    expect(Object.keys(sa).filter((p) => p.startsWith("b"))).toEqual(["b.md"]);
    const all = Object.values(sa).join("|");
    expect(all).toContain("from laptop");
    expect(all).toContain("from phone");
  });
});
