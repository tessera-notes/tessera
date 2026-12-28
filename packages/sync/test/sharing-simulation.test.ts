// Randomised convergence test for shared vaults: an owner and two members,
// each on two devices, edit, rename and delete while going offline and
// online, while the owner changes roles, removes and re-invites members and
// revokes invites. Now and then a user loses a device: another of their
// devices replaces the account keys and finishes the key change, their other
// devices sign in again with the new password, and the old keys go to a
// "thief". At the end the devices of the owner and of every active member are
// identical (apart from each device's local copies), no text a user wrote
// while they could write is lost, a user who is out of the vault cannot open
// its newest key, and no key or change made after a key replacement is open
// to the old keys or signed with them. Some users start with accounts from
// before next keys and get one at a later password login: from then on every
// vault they are in carries their commitment.
//
// The server keeps replaced versions for one second only, and the admin runs
// housekeeping now and then, so devices that come back from offline find the
// versions they last saw pruned. In each seed one device stays offline past
// the retention period while writers on other devices edit a file twice and
// delete another, and housekeeping prunes rows it never received. At the end
// the server still holds every file's newest version, which is what the
// devices hold, and no text is lost.
//
// Devices and the server also crash (spec "notes never get lost", 5.7). A
// device's app is killed between a blob upload and its commit, between a
// commit and the state save that records it, or in the middle of a pull,
// and starts again from what it had saved. The server is restarted on the
// same data, sometimes killed. Now and then it is backed up and, a few
// rounds later, restored from that backup, which signs everyone out: each
// device logs in again and either puts back what the server lost by itself
// or, when the vault's members or keys went back too, stops for the manual
// Reconnect, which the simulation then does as a user would. In each seed
// one writer's device writes, goes away and stays away through two
// restores, and its text comes back when it returns. Deleted files show in
// the deleted listing, with an earlier version to restore, while their
// tombstones are younger than the retention period. Account keys are not
// replaced while a backup waits to be restored (spec 5.3: those changes are
// not re-applied after a restore, and users replace keys again by hand).

import { DatabaseSync } from "node:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Vault, type TFile } from "@tessera-notes/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import { b64u, decrypt, equalBytes, fromB64u, newAccount, openSealed, sha256, verify, type UserKeys } from "../src/crypto";
import {
  connectExistingVault,
  connectNewVault,
  reconnectVault,
  SyncEngine,
  uploadAsNewVault,
  VaultGoneError,
  type RestoreCause,
} from "../src/engine";
import { finishKeyChange } from "../src/finish-keychange";
import { KeyChangedError, Keyring, KeyringRollbackError, MemoryKeyringVersionStore, type KeyNotice } from "../src/keyring";
import { CHANGE_DOMAIN, type ChangeRecord, type Role } from "../src/records";
import type { RemoteChange } from "../src/protocol";
import { MemorySyncState, type VaultSyncState } from "../src/state";
import { openContent, openMeta, verifyRecord } from "../src/verify";
import { acceptInvite, changeRole, createInvite, parseInviteLink, removeMember, revokeInvite } from "../src/sharing";
import { loadVaultKeys } from "../src/vault-keys";
import { ALL_ON, device, newUser, snapshot, type Device } from "./helpers/devices";
import { startServer, type TestServer } from "./helpers/server";

/** How long the server keeps replaced versions, in seconds (a test-only
 * setting of the server). */
const RETENTION_S = 1;

let server: TestServer;
/** The server's admin, who runs housekeeping. */
let admin: SyncAccount;
beforeAll(async () => {
  server = await startServer({ retentionSeconds: RETENTION_S });
  // The first account spends the setup code and is the admin.
  ({ account: admin } = await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, {
    name: "x",
    platform: "test",
  }));
});
afterAll(() => server.stop());

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

const timing = { debounceMs: 20, pollMs: 1000 };

/** Users out of the vault at the end of a seed, whose keys were checked. */
let removedChecked = 0;
/** Envelopes and changes checked against a "thief"'s keys at the end of a
 * seed. */
let thiefChecks = 0;

/** Users with a next key whose chain entry was checked at the end of a
 * seed, among them users from before next keys. */
let commitmentChecks = 0;
let bootstrapChecks = 0;

/** Change rows housekeeping pruned across the seeds. */
let prunedRows = 0;
/** Change rows a device offline past the retention period never received,
 * because housekeeping pruned them before it came back. */
let missedRows = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where a device's app is killed (see `crash`). */
type KillPoint = "after blob upload" | "after commit" | "mid-pull";
/** The crash and restore actions, and the recovery paths after a restore,
 * as often as they ran across the seeds. */
const ran = {
  "kill after blob upload": 0,
  "kill after commit": 0,
  "kill mid-pull": 0,
  "server restart": 0,
  "server kill": 0,
  backup: 0,
  restore: 0,
  "two restores while away": 0,
  /** Its text, which only it held, was back on the server after. */
  "text back after two restores": 0,
  "automatic recovery": 0,
  "reconnect (changes)": 0,
  "reconnect (chain)": 0,
  "reconnect (keyring)": 0,
  "vault gone": 0,
  /** A user the vault was gone for uploaded their folder as a vault of
   * their own, as the app offers. */
  "upload as new": 0,
  "deleted listed": 0,
  "deleted too old to check": 0,
};
/** Users who moved to a vault of their own, checked at the end of a seed. */
let movedChecked = 0;
/** Kills armed that never fired (nothing to upload or pull). */
let unfiredKills = 0;

/** A device's saved sync state: once its app is killed, nothing more is
 * saved, so a restart finds only what was saved before. */
class CrashState extends MemorySyncState {
  dead = false;
  override async save(state: VaultSyncState): Promise<void> {
    if (!this.dead) await super.save(state);
  }
}

let oldAccounts = 0;
/** A user signed up the way clients before next keys did. */
async function userWithoutNextKey(): Promise<{ email: string; password: string }> {
  const email = `old${++oldAccounts}-${Date.now()}@example.com`;
  const password = "engine test password";
  const { signup } = await newAccount(password);
  await new SyncApi(server.url).signup({
    ...signup,
    nextSignHash: undefined,
    encNextKey: undefined,
    encNextKeyRecovery: undefined,
    email,
    device: { name: "setup", platform: "test" },
  });
  return { email, password };
}

/** Where a user stands, as the owner's chain and invite list say. */
type Standing = Role | "pending" | "out";
const writes = (s: Standing) => s === "owner" || s === "editor";

/** The keys a lost device held, and the vault's epochs when they were
 * replaced. */
interface Thief {
  keys: UserKeys;
  /** The chain's head version just before. */
  version: number;
  /** The user's envelopes as served just before: what the thief holds. */
  served: string[];
}

interface SimUser {
  name: string;
  email: string;
  /** The current password: each key replacement sets a new one. */
  password: string;
  replaced: number;
  thieves: Thief[];
  devices: SimDevice[];
  /** An invite link sent to this user and not accepted yet. */
  link: string | null;
  standing: Standing;
  /** The tick of the last time this user stopped being able to write. */
  lastDemotion: number;
  /** Every envelope this user was ever served, collected before removals. */
  held: string[];
  /** The account started without a next key. */
  old: boolean;
  /** It has one: logins register one from then on. */
  bootstrapped: boolean;
  /** The vault this user uploaded their folder as after the shared vault
   * was gone for them (see `moveOn`): they are out of the shared vault for
   * good, and their devices sync that one. */
  home: string | null;
}

interface SimDevice extends Device {
  online: boolean;
  /** Fails every request while offline. */
  gate: typeof fetch;
  /** Signed out by a key replacement on another device of the user: it
   * signs in again with the new password once online. */
  relogin: boolean;
  seen: MemoryKeyringVersionStore;
  user: SimUser;
  /** Paths of local copies here, followed through this device's renames. */
  localOnly: Set<string>;
  /** Files created here while the user could write, not known yet to be
   * uploaded; followed through renames. */
  created: Set<string>;
  /** Files of the user's own that may stay only here: created while unable
   * to upload (reader, pending or out), or created as a writer and not
   * uploaded when a demotion was seen; followed through renames. */
  ownNew: Set<string>;
  /** Files and local copies renamed here while this device's engine was
   * halted at a removal, followed through renames: a known limit (see the
   * rename). */
  haltRenamed: Set<string>;
  /** Files here that a restore of the server took off it (made or
   * uploaded after the backup), followed through renames: a reader's may
   * stay only here, as it cannot upload them again. */
  restoreOnly: Set<string>;
  state: CrashState;
  /** The app was killed: every request fails and nothing is saved until
   * it starts again. */
  dead: boolean;
  /** Where the app is to be killed next, and how far it got. */
  kill: { point: KillPoint; blobs: number; fired: boolean } | null;
  /** Signed out by a restore of the server: it logs in again and starts
   * from its saved state. */
  fromState: boolean;
  /** Since the last restore that it has not synced past yet: the
   * generation its state synced with then, and whether a restore since
   * went back below what it had seen (so the server lost something it
   * holds). */
  lost: { generation: string | undefined; behind: boolean } | null;
  /** The vault this device's folder syncs: the shared one, or its user's
   * own (`SimUser.home`). */
  home: string;
}

interface Token {
  text: string;
  device: SimDevice;
  user: SimUser;
  /** The user could write when it was written, into a file that uploads. */
  writable: boolean;
  tick: number;
}

/** The same session without the offline gate. */
function ungated(d: Device): SyncApi {
  const api = new SyncApi(server.url);
  api.token = d.account.api.token;
  return api;
}

/** Rows read from the server's database. */
function fromDb<T>(sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(join(server.dataDir, "tessera.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/** Every envelope the server stores for a vault, read from its database: what
 * a server colluding with a removed member could hand out. */
function storedEnvelopes(vaultId: string): { epoch: number; userId: string; sealed: string }[] {
  return fromDb("SELECT epoch, user_id AS userId, sealed FROM envelopes WHERE vault_id = ?", vaultId);
}

/** The seqs of a vault's change rows after `since`, as the database holds
 * them. */
function storedSeqs(vaultId: string, since: number): number[] {
  return fromDb<{ seq: number }>("SELECT seq FROM changes WHERE vault_id = ? AND seq > ?", vaultId, since).map((r) => r.seq);
}

/** The key an envelope holds, when one of `keys` opens it. */
function openWith(sealed: string, keys: UserKeys[]): Uint8Array | null {
  for (const k of keys) {
    try {
      return openSealed(fromB64u(sealed), k);
    } catch {
      // the next key
    }
  }
  return null;
}

/** Requests of a user's clients: one from before next keys registers
 * none. */
function nextKeyGate(user: { bootstrapped: boolean }): typeof fetch {
  return async (input, init) => {
    if (!user.bootstrapped && String(input).endsWith("/auth/next-key")) {
      return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Content-Type": "application/json" } });
    }
    return fetch(input, init);
  };
}

async function runSeed(seed: number) {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
  // SIM_TRACE=<seed> prints a seed's trace; SIM_TRACE_DIR=<folder> keeps
  // the trace of every seed that fails there.
  const traced: string[] = [];
  const trace = (...a: unknown[]) => {
    if (process.env.SIM_TRACE === String(seed)) process.stderr.write(`${a.join(" ")}\n`);
    if (process.env.SIM_TRACE_DIR) traced.push(a.join(" "));
  };
  let tick = 0;

  const users: SimUser[] = [];
  const all: SimDevice[] = [];
  for (const [i, name] of ["Owner", "Ann", "Ben"].entries()) {
    // From the seed, not `rand`: every mix of users from before next keys
    // across the first seeds.
    const old = ((seed >> i) & 1) === 1;
    const creds = old ? await userWithoutNextKey() : await newUser(server);
    const user: SimUser = {
      name, ...creds, replaced: 0, thieves: [],
      devices: [], link: null, standing: name === "Owner" ? "owner" : "out", lastDemotion: 0, held: [],
      old, bootstrapped: !old, home: null,
    };
    for (const which of ["laptop", "phone"]) {
      const d = {
        online: true,
        relogin: false,
        seen: new MemoryKeyringVersionStore(),
        user,
        localOnly: new Set<string>(),
        created: new Set<string>(),
        ownNew: new Set<string>(),
        haltRenamed: new Set<string>(),
        restoreOnly: new Set<string>(),
        dead: false,
        kill: null,
        fromState: false,
        lost: null,
        home: "",
      } as SimDevice;
      const die = () => {
        d.dead = true;
        d.state.dead = true;
        d.kill!.fired = true;
        d.kill = null;
        return new TypeError("killed");
      };
      const gate: typeof fetch = async (input, init) => {
        if (!d.online || d.dead) throw new TypeError("offline");
        const url = String(input);
        const method = init?.method ?? "GET";
        const k = d.kill;
        const blob = /\/blobs\/[^/]+$/.test(url);
        if (k?.point === "after blob upload") {
          if (method === "PUT" && blob) k.blobs++;
          else if (method === "POST" && url.endsWith("/commit") && k.blobs > 0) throw die();
        } else if (k?.point === "after commit" && method === "POST" && url.endsWith("/commit")) {
          // The server commits; the app dies before it hears so. A commit
          // the server refused leaves nothing to lose: no kill yet.
          const res = await fetch(input, init);
          const body = res.ok ? ((await res.clone().json()) as { results?: { ok: boolean }[] }) : {};
          if (!body.results?.some((r) => r.ok)) return res;
          throw die();
        } else if (k?.point === "mid-pull" && method === "GET" && blob) {
          // The first change fetched is written to disk; the app dies
          // fetching the next.
          if (++k.blobs === 2) throw die();
        }
        return nextKeyGate(user)(input, init);
      };
      d.gate = gate;
      const files: Record<string, string> = name === "Owner" && which === "laptop" ? { "start.md": "start\n" } : {};
      Object.assign(d, await device(server, creds, `${name} ${which}`, files, gate), { state: new CrashState() });
      user.devices.push(d);
      all.push(d);
    }
    users.push(user);
  }
  const [owner, ...members] = users as [SimUser, SimUser, SimUser];
  const ringOf = (d: SimDevice) => Keyring.load(d.account.api, d.account, d.seen);

  const first = owner.devices[0]!;
  const created = await connectNewVault({
    vault: first.vault, api: first.account.api, account: first.account, state: first.state, deviceName: first.name,
    options: ALL_ON, name: "Team notes", keyring: await ringOf(first), keyringSeen: first.seen, ...timing,
  });
  first.engine = created.engine;
  const vaultId = created.vaultId;
  for (const d of all) d.home = vaultId;
  const listen = (d: SimDevice, e: SyncEngine) => {
    e.on("activity", (x) => trace(`  ${d.name} ${JSON.stringify(x)}`));
    e.on("error", (x) => trace(`  ${d.name} error ${String(x)}`));
  };
  const connect = async (d: SimDevice, id = vaultId) => {
    d.home = id;
    d.engine = await connectExistingVault({
      vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name,
      options: ALL_ON, vaultId: id, keyring: await ringOf(d), keyringSeen: d.seen, ...timing,
    });
    listen(d, d.engine);
  };
  /** The app starts its engine from the saved sync state, as after a
   * restart or a new login. */
  const startFromState = async (d: SimDevice) => {
    d.engine = new SyncEngine({
      vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name,
      options: ALL_ON, vaultId: d.home, useKeyring: true, keyringSeen: d.seen, ...timing,
    });
    listen(d, d.engine);
    await d.engine.start();
  };
  first.engine.on("activity", (x) => trace(`  ${first.name} ${JSON.stringify(x)}`));
  await connect(owner.devices[1]!);

  /** Sessions of users none of whose devices is signed in since a restore
   * (all of them offline then), for reading what the server holds. */
  const watchers = new Map<SimUser, SyncApi>();
  /** The user's session on a device still signed in (the one that replaced
   * the keys last always is), without the gate. */
  const session = (u: SimUser) => {
    const d = u.devices.find((x) => !x.relogin);
    return d ? ungated(d) : watchers.get(u)!;
  };
  const watch = async () => {
    for (const u of users) {
      if (u.devices.some((x) => !x.relogin) || watchers.has(u)) continue;
      const a = await SyncAccount.logIn(new SyncApi(server.url, nextKeyGate(u)), u.email, u.password, { name: `${u.name} watcher`, platform: "test" });
      watchers.set(u, a.api);
    }
  };
  // The chain and invite list, read as the owner without the gate.
  const observer = () => session(owner);
  const observe = async () => {
    // A path the device's state shows synced is shared from then on: it is
    // neither still waiting to upload nor allowed to stay only here.
    for (const d of all) {
      const st = await d.state.load(vaultId);
      for (const f of Object.values(st?.files ?? {})) {
        if (f.deleted || f.absent) continue;
        d.created.delete(f.path);
        d.ownNew.delete(f.path);
      }
    }
    // Invites first: an activation between the two reads shows in the chain.
    const invites = await observer().listInvites(vaultId);
    const chain = [...(await observer().keys(vaultId)).membership].sort((a, b) => a.version - b.version);
    const roles = new Map<string, Role>();
    for (const { record: r } of chain) {
      if (r.op === "remove") roles.delete(r.userId);
      else roles.set(r.userId, r.role);
    }
    for (const u of users) {
      const id = u.devices[0]!.account.userId;
      const standing: Standing =
        roles.get(id) ?? (invites.some((i) => i.status === "accepted" && i.accepted?.userId === id) ? "pending" : "out");
      if (writes(u.standing) && !writes(standing)) {
        u.lastDemotion = ++tick;
        // What was created as a writer and is not synced yet may now stay
        // only on its device.
        for (const d of u.devices) {
          const st = await d.state.load(vaultId);
          const synced = new Set(Object.values(st?.files ?? {}).filter((f) => !f.deleted).map((f) => f.path));
          for (const p of d.created) if (!synced.has(p)) d.ownNew.add(p);
          d.created.clear();
        }
      }
      if (standing !== u.standing) trace(`${u.name}: ${u.standing} -> ${standing}`);
      u.standing = standing;
    }
  };

  /** Ready-to-use keys and keyring on an owner device. */
  const ownerKeys = async (d: SimDevice) => {
    const ring = await ringOf(d);
    return { ring, keys: await loadVaultKeys(d.account.api, d.account, vaultId, ring.pinFor(vaultId)) };
  };
  /** A membership change refused because the chain moved (another owner
   * device activated someone meanwhile) is decided again on fresh keys, as
   * the app does. */
  const again = async (f: () => Promise<unknown>) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof SyncApiError && e.code === "stale") || attempt === 3) throw e;
        trace("stale chain, again");
      }
    }
  };
  /** Remove a member, keeping every envelope they were served first. */
  const remove = async (d: SimDevice, u: SimUser) => {
    const held = await session(u).keys(vaultId);
    u.held.push(...held.envelopes.map((e) => e.sealed));
    trace(`${d.name} removes ${u.name}`);
    await again(async () => {
      const { ring, keys } = await ownerKeys(d);
      await removeMember(d.account.api, d.account, ring, keys, u.devices[0]!.account.userId, []);
    });
  };
  const invite = async (d: SimDevice, u: SimUser, role: "editor" | "reader") => {
    const { ring, keys } = await ownerKeys(d);
    u.link = await createInvite(d.account.api, d.account, ring, keys, "Team notes", role);
    trace(`${d.name} invites ${u.name} as ${role}`);
  };
  const accept = async (u: SimUser) => {
    const d = u.devices[0]!;
    const link = u.link!;
    u.link = null;
    const ring = await ringOf(d);
    try {
      await acceptInvite(d.account.api, d.account, ring, link);
    } catch (e) {
      // The owner replaced its keys while this user could not follow it
      // through the chain: the keyring pins keys the lost device held, the
      // invite names the new ones, and nothing is accepted.
      if (!(e instanceof KeyChangedError && e.userId === first.account.userId)) throw e;
      const stale = [ring.vaults.get(vaultId)?.ownerSignPublic, ring.pins.get(e.userId)?.signPublic].filter(
        // The owner's keys now, from a device still signed in.
        (k): k is Uint8Array => !!k && !equalBytes(k, owner.devices.find((x) => !x.relogin)!.account.keys.signPublic),
      );
      const thief = (k: Uint8Array) => owner.thieves.some((t) => equalBytes(t.keys.signPublic, k));
      expect(stale.length > 0 && stale.every(thief), `seed ${seed}: ${u.name} refused an owner key no lost device held`).toBe(true);
      trace(`${d.name} refuses the invite: the owner's keys changed`);
      return;
    }
    trace(`${d.name} accepts`);
  };

  // Each member joins through a real link, on their first device.
  for (const u of members) {
    await invite(first, u, rand() < 0.5 ? "editor" : "reader");
    await accept(u);
    for (const d of u.devices) await connect(d);
  }
  for (const d of all) await d.engine!.syncNow();
  for (const d of all) await d.engine!.syncNow();
  await observe();

  /** Devices signed out by a key replacement elsewhere sign in again with
   * the new password once online: a new session, account and keyring, and a
   * new engine on the same sync state. A user out of the vault gets an
   * engine that finds the removal, as the app's would. */
  const relogin = async () => {
    for (const d of all) {
      if (!d.online || !d.relogin) continue;
      const u = d.user;
      trace(`${d.name} signs in again`);
      await d.engine?.stop();
      d.account = await SyncAccount.logIn(new SyncApi(server.url, d.gate), u.email, u.password, { name: d.name, platform: "test" });
      d.relogin = false;
      if (d.fromState) {
        d.fromState = false;
        await startFromState(d);
      } else if (u.standing !== "out") {
        await connect(d);
      } else {
        await startFromState(d);
      }
    }
  };

  /** A user from before next keys logs in with the password on every online
   * device, which registers a next key (the first) and verifies it; the
   * other devices do once online. Their engines then commit it in the
   * vault. */
  const bootstrap = async (u: SimUser) => {
    trace(`${u.name} logs in with the password and gets a next key`);
    u.bootstrapped = true;
    for (const x of u.devices) x.relogin = true;
    await relogin();
  };

  /** A user loses a device: the online device `d` replaces the account keys
   * with a new password and finishes the key change in every vault; the
   * user's other devices are signed out, and the old keys go to a thief. */
  const lostDevice = async (d: SimDevice) => {
    const u = d.user;
    const password = `${u.email} password ${++u.replaced}`;
    trace(`${d.name} replaces ${u.name}'s keys`);
    const version = Math.max(...(await observer().keys(vaultId)).membership.map((m) => m.version));
    // Out of the vault (404): nothing served.
    const served = await session(u)
      .keys(vaultId)
      .then((k) => k.envelopes.map((e) => e.sealed))
      .catch((e: unknown) => {
        if (e instanceof SyncApiError && e.status === 404) return [];
        throw e;
      });
    // The replacement commits a next key first when the account has none.
    u.bootstrapped = true;
    const { old } = await d.account.replaceKeys(u.password, password, d.seen);
    u.password = password;
    u.thieves.push({ keys: old, version, served });
    const others = u.devices.filter((x) => x !== d);
    for (const x of others) {
      x.relogin = true;
      // The other sessions (the lost one's among them) are gone.
      const gone = await ungated(x).me().catch((e: unknown) => e);
      expect(gone instanceof SyncApiError && gone.status, `seed ${seed}: ${x.name} still signed in`).toBe(401);
    }
    const notices: KeyNotice[] = [];
    watchers.delete(u);
    const done = await finishKeyChange(d.account.api, d.account, notices, await ringOf(d));
    for (const w of done.warnings) trace(`  ${d.name} warning: ${w}`);
    if (u === owner) {
      // Every invite of the vault is revoked by the owner's rekey.
      for (const m of members) m.link = null;
    }
  };

  /** After a restore of the server, a device whose engine stopped as
   * restored is reconnected by its user, as the app's Reconnect does it:
   * when the keyring went back as well, its floor on this device starts
   * over. A vault the server no longer has for this user (one they joined
   * after the backup, or their own made after it) is left for one of their
   * own (`moveOn`). */
  const reconnect = async (d: SimDevice) => {
    let cause: RestoreCause | undefined = d.engine!.status.restoredBy;
    ran[`reconnect (${cause ?? "changes"})`]++;
    trace(`${d.name} reconnects after a restore (${cause})`);
    d.lost = null;
    await d.engine!.stop();
    const opts = {
      vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name,
      options: ALL_ON, vaultId: d.home, useKeyring: true, keyringSeen: d.seen, ...timing,
      beforeStart: (e: SyncEngine) => {
        d.engine = e;
        listen(d, e);
      },
    };
    try {
      try {
        await reconnectVault({ ...opts, ...(cause && { cause }) });
      } catch (e) {
        if (!(e instanceof KeyringRollbackError) || cause === "keyring") throw e;
        cause = "keyring";
        await reconnectVault({ ...opts, cause });
      }
    } catch (e) {
      if (!(e instanceof VaultGoneError)) throw e;
      ran["vault gone"]++;
      trace(`${d.name}: the vault is gone for ${d.user.name}`);
      await moveOn(d, cause === "keyring");
    }
  };

  /** The vault this device syncs is gone for its user. The app offers to
   * upload the folder as a new vault: the user's first device to find it
   * gone does so (with the keyring's floor starting over when the keyring
   * went back with the server, as the app does), and the user connects
   * their other devices to that vault. From then on the user is out of the
   * shared vault for good (not invited again). */
  const moveOn = async (d: SimDevice, keyringBack: boolean) => {
    const u = d.user;
    if (keyringBack) await d.seen.clear();
    if (!u.home || u.home === d.home) {
      const made = await uploadAsNewVault({
        fromVaultId: d.home, vault: d.vault, api: d.account.api, account: d.account, keyring: await ringOf(d),
        keyringSeen: d.seen, state: d.state, deviceName: d.name, options: ALL_ON, name: `${u.name}'s notes`, ...timing,
        beforeStart: (e) => {
          d.engine = e;
          listen(d, e);
        },
      });
      u.home = d.home = made.vaultId;
      ran["upload as new"]++;
      trace(`${d.name} uploads the folder as ${u.name}'s own vault ${u.home}`);
    } else {
      trace(`${d.name} connects to ${u.name}'s own vault`);
      await connect(d, u.home);
    }
  };

  /** A device that synced with the server since a restore that lost what
   * it had seen, and did so by itself, recovered automatically. */
  const noteRecovered = async (d: SimDevice) => {
    if (!d.lost || d.engine!.status.state === "restored") return;
    const st = await d.state.load(d.home);
    if (st?.generation === d.lost.generation) return;
    if (d.lost.behind) {
      ran["automatic recovery"]++;
      trace(`${d.name} recovered by itself`);
    }
    d.lost = null;
  };

  /** A device whose engine stopped at a removal starts again once its user
   * is back in the vault (pending or active); one stopped by a restore is
   * reconnected. */
  const revive = async () => {
    await relogin();
    for (const d of all) {
      if (!d.online || d.relogin) continue;
      if (d.engine!.status.state === "restored") await reconnect(d);
      // A user who moved to a vault of their own connects their other
      // devices to it once they find themselves out of the shared one.
      if (d.user.home && d.home !== d.user.home && d.engine!.status.state === "removed") {
        trace(`${d.name} connects to ${d.user.name}'s own vault`);
        await d.engine!.stop();
        await connect(d, d.user.home);
      }
      if (d.user.standing !== "out" && d.engine!.status.state === "removed") {
        trace(`${d.name} reconnects`);
        await d.engine!.stop();
        await connect(d);
      }
      await noteRecovered(d);
    }
  };

  const tokens: Token[] = [];
  const knowinglyDeleted = new Set<string>();
  let counter = 0;
  const onlineOwner = () => owner.devices.filter((d) => d.online);

  /** One of the owner's or members' sharing actions, when one applies. */
  const sharingAction = async () => {
    const od = onlineOwner();
    const active = members.filter((u) => u.standing === "editor" || u.standing === "reader");
    const choices: (() => Promise<void>)[] = [];
    // Twice as likely as any one owner action, so more members end active.
    for (const u of members) {
      if (u.link && !u.home && u.devices[0]!.online) choices.push(() => accept(u), () => accept(u));
    }
    if (od.length) {
      const d = pick(od);
      for (const u of active) {
        choices.push(async () => {
          const to = u.standing === "editor" ? "reader" : "editor";
          trace(`${d.name} makes ${u.name} ${to}`);
          await again(async () => changeRole(d.account.api, d.account, (await ownerKeys(d)).keys, u.devices[0]!.account.userId, to));
        });
        if (rand() < 0.5) {
          choices.push(async () => {
            await remove(d, u);
            await invite(d, u, rand() < 0.5 ? "editor" : "reader");
          });
        }
      }
      for (const u of members) {
        if (u.link && rand() < 0.3) {
          choices.push(async () => {
            trace(`${d.name} revokes ${u.name}'s invite`);
            const { ring, keys } = await ownerKeys(d);
            await revokeInvite(d.account.api, d.account, ring, keys, parseInviteLink(u.link!).inviteId, []);
            u.link = null;
          });
        }
        if (u.standing === "out" && !u.link && !u.home) choices.push(() => invite(d, u, rand() < 0.5 ? "editor" : "reader"));
      }
    }
    if (choices.length) await pick(choices)();
    await observe();
  };

  const isLocalOnly = (d: SimDevice, path: string) => path.includes("(local copy") || d.localOnly.has(path);

  const append = async (d: SimDevice, f: TFile) => {
    const text = `token-${seed}-${counter++}`;
    tokens.push({ text, device: d, user: d.user, writable: writes(d.user.standing) && !isLocalOnly(d, f.path), tick: ++tick });
    await d.vault.modify(f, (await d.vault.read(f)) + text + "\n");
    trace(`${d.name} (${d.user.standing}) append ${text} to ${f.path}`);
  };
  /** Files deleted on purpose that the server knew, by file id, and the
   * seq of the last tombstone of each checked in the deleted listing. */
  const deletions = new Map<string, number>();
  const deleteFile = async (d: SimDevice, f: TFile) => {
    for (const t of (await d.vault.read(f)).split("\n")) if (t.startsWith("token-")) knowinglyDeleted.add(t);
    const id = d.engine?.fileIdOf(f.path);
    if (id && !deletions.has(id)) deletions.set(id, 0);
    trace(`${d.name} delete ${f.path}`);
    await d.vault.delete(f);
  };

  /** The admin runs housekeeping: versions replaced more than the retention
   * period ago go, and so do the rows before a tombstone that old. */
  const housekeeping = async () => {
    const r = await admin.api.adminHousekeeping();
    prunedRows += r.versions + r.tombstones;
    trace(`housekeeping: ${r.versions} versions, ${r.tombstones} tombstones`);
  };

  /** A device goes offline. A writer on another device edits a file twice
   * and deletes another; once the retention period has passed, housekeeping
   * prunes rows the device never received. Then it comes back. */
  const offlinePastRetention = async () => {
    for (const x of all) x.online = true;
    await revive();
    // The owner's devices always qualify.
    const away = pick(all.filter((x) => x.user.standing !== "out" && x.user.standing !== "pending"));
    await away.engine!.syncNow();
    // Preconditions, so that a failure below names its cause: the device
    // synced cleanly, and its cursor is not past the server's head.
    expect(away.engine!.status, `seed ${seed}: ${away.name} before going offline`).toMatchObject({ state: "idle", errors: [] });
    away.online = false;
    const known = await away.state.load(vaultId);
    const cursor = known?.cursor ?? 0;
    expect(cursor, `seed ${seed}: ${away.name}'s cursor is past the head`).toBeLessThanOrEqual(dbHead());
    const knownPaths = new Set(Object.values(known?.files ?? {}).filter((f) => !f.deleted).map((f) => f.path));
    trace(`${away.name} goes offline past the retention period at ${cursor}`);
    // It writes while offline.
    const mine = away.vault.getMarkdownFiles();
    if (mine.length) await append(away, pick(mine));
    // The owner's other device is always one.
    const w = pick(all.filter((x) => x !== away && x.online && !x.relogin && writes(x.user.standing)));
    const shared = () => w.vault.getMarkdownFiles().filter((f) => !isLocalOnly(w, f.path));
    // Preferably files the device knows, so that versions it saw are pruned.
    const choose = () => {
      const xs = shared();
      const seen = xs.filter((f) => knownPaths.has(f.path));
      return seen.length ? pick(seen) : xs.length ? pick(xs) : null;
    };
    let f = choose();
    if (!f) {
      f = await w.vault.create(`past${seed}-${counter++}.md`, "");
      w.created.add(f.path);
      await w.engine!.syncNow();
    }
    const versionOf = async () => (await w.state.load(vaultId))!.files[w.engine!.fileIdOf(f.path) ?? ""]?.version ?? 0;
    const startVersion = await versionOf();
    const startHead = dbHead();
    for (let i = 0; i < 2; i++) {
      await append(w, f);
      await w.engine!.syncNow();
      expect(w.engine!.status, `seed ${seed}: ${w.name} writing while ${away.name} is away`).toMatchObject({ state: "idle", errors: [] });
    }
    // Both commits landed.
    expect(await versionOf(), `seed ${seed}: ${w.name}'s two versions of ${f.path}`).toBeGreaterThanOrEqual(startVersion + 2);
    expect(dbHead(), `seed ${seed}: the head after ${w.name}'s commits`).toBeGreaterThanOrEqual(startHead + 2);
    const others = shared().filter((x) => x !== f);
    const g = others.length ? pick(others) : null;
    if (g) {
      await deleteFile(w, g);
      await w.engine!.syncNow();
    }
    const before = storedSeqs(vaultId, cursor);
    await sleep(RETENTION_S * 1000 + 300);
    await housekeeping();
    const left = new Set(storedSeqs(vaultId, cursor));
    const missed = before.filter((x) => !left.has(x)).length;
    expect(missed, `seed ${seed}: housekeeping pruned nothing ${away.name} missed`).toBeGreaterThan(0);
    missedRows += missed;
    trace(`${away.name} comes back, ${missed} rows since ${cursor} pruned`);
    away.online = true;
    await revive();
    await away.engine!.syncNow();
  };

  /** The vault's head seq, as the server's database holds it. */
  const dbHead = () => fromDb<{ head: number | null }>("SELECT MAX(seq) AS head FROM changes WHERE vault_id = ?", vaultId)[0]?.head ?? 0;

  /** Every change the server holds for the vault, oldest first. */
  const allChangesNow = async () => {
    const out: RemoteChange[] = [];
    for (let since = 0; ; ) {
      const page = await observer().changes(vaultId, since, 500);
      out.push(...page.changes);
      const last = page.changes.at(-1)?.seq;
      if (last === undefined || last >= page.headSeq) return out;
      since = last;
    }
  };

  /** A file deleted on purpose whose tombstone on the server is younger
   * than the retention period is in the deleted listing, and the server
   * still holds an earlier version of it, with its content, to restore. A
   * tombstone put back after a restore is checked again. */
  const checkDeletedListed = async () => {
    if (deletions.size === 0) return;
    const newestNow = async () => {
      const out = new Map<string, RemoteChange>();
      for (const c of await allChangesNow()) out.set(c.fileId, c);
      return out;
    };
    const candidates: RemoteChange[] = [];
    for (const [id, c] of await newestNow()) {
      if (!deletions.has(id) || !c.deleted || c.seq === deletions.get(id)) continue;
      // Read the listing and the versions well within the period.
      if (Date.now() - c.time > RETENTION_S * 1000 - 400) {
        deletions.set(id, c.seq);
        ran["deleted too old to check"]++;
        continue;
      }
      candidates.push(c);
    }
    if (candidates.length === 0) return;
    const listed = new Set((await observer().deleted(vaultId)).map((x) => x.fileId));
    // Devices sync meanwhile: only a tombstone that was the file's newest
    // change both before and after the listing was read must be in it.
    const after = await newestNow();
    for (const c of candidates) {
      if (after.get(c.fileId)?.seq !== c.seq) continue;
      deletions.set(c.fileId, c.seq);
      const earlier = (await observer().versions(vaultId, c.fileId)).filter((v) => v.version < c.version && !v.deleted).at(-1);
      // Deleted before it ever had content on the server: nothing to list.
      if (!earlier) continue;
      expect(listed.has(c.fileId), `seed ${seed}: deleted file ${c.fileId} (seq ${c.seq}) is not in the deleted listing`).toBe(true);
      if (earlier.contentBlobId) await observer().getBlob(vaultId, earlier.contentBlobId);
      ran["deleted listed"]++;
    }
  };

  /** A device's app is killed at `point` and starts again from what it
   * saved: a new vault scan, the same account, and a new engine on the
   * saved sync state. Before a kill after an upload or a commit, the
   * device writes something; before a kill mid-pull, another writer's
   * device writes to two files. */
  const crash = async (point: KillPoint) => {
    const ready = (x: SimDevice) =>
      x.online && !x.relogin && x.user.standing !== "out" && x.user.standing !== "pending" &&
      !["restored", "removed", "signed-out"].includes(x.engine!.status.state);
    const writers = all.filter((x) => ready(x) && writes(x.user.standing));
    const shared = (x: SimDevice) => x.vault.getMarkdownFiles().filter((f) => !isLocalOnly(x, f.path));
    const write = async (w: SimDevice) => {
      const xs = shared(w);
      if (xs.length && rand() < 0.8) return append(w, pick(xs));
      const p = `crash${seed}-${counter++}.md`;
      w.created.add(p);
      await append(w, await w.vault.create(p, ""));
    };
    let d: SimDevice;
    const plan = { point, blobs: 0, fired: false };
    if (point === "mid-pull") {
      const readers = all.filter(ready);
      if (!readers.length) return;
      d = pick(readers);
      const others = writers.filter((x) => x !== d);
      if (!others.length) return;
      const w = pick(others);
      await d.engine!.syncNow();
      d.kill = plan;
      trace(`${d.name} is to be killed mid-pull`);
      for (let i = 0; i < 2; i++) await write(w);
      await w.engine!.syncNow();
      await d.engine!.syncNow();
    } else {
      if (!writers.length) return;
      d = pick(writers);
      d.kill = plan;
      trace(`${d.name} is to be killed ${point}`);
      await write(d);
      await d.engine!.syncNow();
    }
    d.kill = null;
    if (!plan.fired) {
      unfiredKills++;
      trace(`${d.name} was not killed: nothing came to that point`);
      return;
    }
    ran[`kill ${point}`]++;
    trace(`${d.name} killed ${point}; it starts again`);
    await d.engine!.stop();
    d.vault.close();
    d.vault = new Vault(d.adapter);
    await d.vault.load();
    d.dead = false;
    d.state.dead = false;
    await startFromState(d);
  };

  /** The server process is restarted on the same data, or killed and
   * started again. */
  const restartServer = async () => {
    const kill = rand() < 0.5;
    trace(`server ${kill ? "killed" : "restarted"}`);
    await server.restart({ kill });
    ran[kill ? "server kill" : "server restart"]++;
  };

  interface Backup {
    file: string;
    /** Each user's invite link when it was taken: a restore brings those
     * invites back as they were. */
    links: Map<SimUser, string | null>;
    round: number;
  }
  let open: Backup | null = null;
  const takeBackup = async (round: number): Promise<Backup> => {
    trace("server backed up");
    ran.backup++;
    return { file: await server.backup(), links: new Map(users.map((u) => [u, u.link])), round };
  };
  /** The admin restores the server from `b`, which signs everyone out:
   * each online device logs in again and starts from its saved state, and
   * the others do once they come back. */
  const restoreFrom = async (b: Backup) => {
    trace(`server restored from the backup of round ${b.round}`);
    await server.restore(b.file);
    ran.restore++;
    // Each backup is restored once: its copy goes, so that runs of many
    // seeds do not fill the temporary folder.
    rmSync(dirname(b.file), { recursive: true, force: true });
    // What the restored server holds, read as the owner on a session of
    // its own, before any device puts anything back.
    const o = await SyncAccount.logIn(new SyncApi(server.url, nextKeyGate(owner)), owner.email, owner.password, { name: "Owner watcher", platform: "test" });
    const view = await loadVaultKeys(o.api, o, vaultId);
    const newestOf = new Map<string, RemoteChange>();
    for (let since = 0; ; ) {
      const page = await o.api.changes(vaultId, since, 500);
      for (const c of page.changes) newestOf.set(c.fileId, c);
      const last = page.changes.at(-1)?.seq;
      if (last === undefined || last >= page.headSeq) break;
      since = last;
    }
    const held = new Set([...newestOf.values()].filter((c) => !c.deleted).map((c) => openMeta(vaultId, view.epochs.get(c.epoch)!, c).path));
    for (const d of all) {
      for (const p of Object.keys(await snapshot(d.adapter))) if (!held.has(p) && !isLocalOnly(d, p)) d.restoreOnly.add(p);
    }
    const head = dbHead();
    for (const d of all) {
      const st = await d.state.load(d.home);
      const known = Math.max(st?.cursor ?? 0, st?.committedSeq ?? 0);
      if (d.lost && d.lost.generation === st?.generation) d.lost.behind ||= known > head;
      else d.lost = { generation: st?.generation, behind: known > head };
      d.relogin = true;
      d.fromState = true;
    }
    for (const u of users) u.link = b.links.get(u) ?? null;
    admin = await SyncAccount.logIn(new SyncApi(server.url), "admin@example.com", "admin pw", { name: "x", platform: "test" });
    watchers.clear();
    await relogin();
    await watch();
    await observe();
    await revive();
    await observe();
  };

  /** The admin restores a backup from a timeline an earlier restore
   * abandoned. A writer's device W writes to a shared file after backup 1,
   * alone, and goes away; backup 2 holds that version. The server is
   * restored from backup 1, and another writer's device V writes the same
   * version of the file again, with other text, and more past it. Then the
   * admin restores backup 2: what V synced at that version is not what the
   * server holds there now, so V cannot tell what was lost and stops for
   * the manual Reconnect ("changes"), which keeps its text. */
  const abandonedTimeline = async () => {
    if (open) {
      await restoreFrom(open);
      open = null;
    }
    for (const x of all) x.online = true;
    await revive();
    const writers = all.filter((x) => !x.relogin && writes(x.user.standing) && x.engine!.status.state !== "restored");
    // The owner's devices always qualify.
    const w = pick(writers);
    const v = pick(writers.filter((x) => x !== w));
    for (let i = 0; i < 2; i++) for (const x of all) await x.engine!.syncNow();
    const known = (x: SimDevice) => x.vault.getMarkdownFiles().filter((f) => !isLocalOnly(x, f.path));
    const both = known(w).filter((f) => known(v).some((g) => g.path === f.path));
    const path = both.length ? pick(both).path : `timeline${seed}-${counter++}.md`;
    if (!both.length) {
      w.created.add(path);
      await w.vault.create(path, "");
      await w.engine!.syncNow();
      await v.engine!.syncNow();
    }
    const first = await takeBackup(-1);
    for (const x of all) if (x !== w) x.online = false;
    await append(w, w.vault.getFileByPath(path)!);
    await w.engine!.syncNow();
    const second = await takeBackup(-1);
    w.online = false;
    for (const x of all) if (x !== w) x.online = true;
    await restoreFrom(first);
    const before = ran["reconnect (changes)"];
    await append(v, v.vault.getFileByPath(path)!);
    for (let i = 0; i < 2; i++) {
      const p = `timeline${seed}-${counter++}.md`;
      v.created.add(p);
      await append(v, await v.vault.create(p, ""));
    }
    await v.engine!.syncNow();
    trace(`${v.name} wrote over ${path} in the restored timeline`);
    await restoreFrom(second);
    trace(`the abandoned timeline: ${ran["reconnect (changes)"] - before} manual reconnects (changes)`);
    w.online = true;
    await revive();
  };

  /** A writer's device writes and syncs past a backup, alone, and goes
   * away. The server is restored from that backup; the others write on,
   * past its cursor, and the server is backed up and restored once more.
   * Then it comes back, and puts back what it wrote. */
  const twoRestoresAway = async () => {
    if (open) {
      await restoreFrom(open);
      open = null;
    }
    for (const x of all) x.online = true;
    await revive();
    const away = pick(all.filter((x) => !x.relogin && writes(x.user.standing) && x.engine!.status.state !== "restored"));
    for (const x of all) await x.engine!.syncNow();
    const first = await takeBackup(-1);
    for (const x of all) if (x !== away) x.online = false;
    const mine = away.vault.getMarkdownFiles().filter((f) => !isLocalOnly(away, f.path));
    const f = mine.length ? pick(mine) : await away.vault.create(`away${seed}-${counter++}.md`, "");
    if (!mine.length) away.created.add(f.path);
    await append(away, f);
    const token = tokens.at(-1)!.text;
    await away.engine!.syncNow();
    const st = (await away.state.load(vaultId))!;
    const uploaded = Object.values(st.files).some((e) => e.base?.includes(token));
    trace(`${away.name} goes away through two restores (${token} ${uploaded ? "uploaded" : "not uploaded"})`);
    away.online = false;
    for (const x of all) if (x !== away) x.online = true;
    await restoreFrom(first);
    const w = pick(all.filter((x) => x !== away && x.online && !x.relogin && writes(x.user.standing)));
    const step = async () => {
      for (let i = 0; i < 2; i++) {
        const p = `between${seed}-${counter++}.md`;
        w.created.add(p);
        await append(w, await w.vault.create(p, ""));
      }
      await w.engine!.syncNow();
    };
    await step();
    const second = await takeBackup(-1);
    await step();
    await restoreFrom(second);
    away.online = true;
    await revive();
    await away.engine!.syncNow();
    ran["two restores while away"]++;
    if (uploaded && writes(away.user.standing)) {
      // Another device of the owner gets it from the server.
      const o = owner.devices.find((x) => x !== away)!;
      await o.engine!.syncNow();
      const text = Object.values(await snapshot(o.adapter)).join("\n");
      expect(text.includes(token), `seed ${seed}: ${away.name}'s ${token} did not come back after two restores`).toBe(true);
      ran["text back after two restores"]++;
    }
  };

  try {
    for (let round = 0; round < 40; round++) {
      await observe();
      await revive();
      if (round === 20) {
        await offlinePastRetention();
        await observe();
      }
      if (round === 10) {
        await abandonedTimeline();
        await observe();
      }
      if (round === 30) {
        await twoRestoresAway();
        await observe();
      }
      if (rand() < 0.3) await sharingAction();
      const d = pick(all);
      const action = rand();
      const files = d.vault.getMarkdownFiles();
      if (action < 0.2) {
        const p = `${pick(["", "notes/", "notes/deep/"])}file${seed}-${counter++}.md`;
        if (!d.vault.getAbstractFileByPath(p)) {
          (writes(d.user.standing) ? d.created : d.ownNew).add(p);
          await d.vault.create(p, "");
        }
        trace(`${d.name} create ${p}`);
      } else if (action < 0.55 && files.length) {
        await append(d, pick(files));
      } else if (action < 0.7 && files.length) {
        const f = pick(files);
        const to = `${pick(["", "notes/", "moved/"])}renamed${seed}-${counter++}.md`;
        trace(`${d.name} rename ${f.path} -> ${to}`);
        if (!d.vault.getAbstractFileByPath(to)) {
          for (const set of [d.created, d.ownNew, d.haltRenamed, d.restoreOnly]) if (set.delete(f.path)) set.add(to);
          if (isLocalOnly(d, f.path)) d.localOnly.add(to);
          // Known limit (parked for milestone 3, like renames made outside
          // Tessera): an engine halted at a removal does not follow the
          // rename, so after a rejoin the new engine finds a new file there
          // (unless its text is still the synced one, which it moves back),
          // which a writer uploads and a reader keeps only here. That holds
          // for a synced file as well as for a local copy.
          if (d.engine!.status.state === "removed") d.haltRenamed.add(to);
          await d.vault.rename(f, to);
        }
      } else if (action < 0.8 && files.length) {
        await deleteFile(d, pick(files));
      } else if (action < 0.9) {
        d.online = !d.online;
        trace(`${d.name} online=${d.online}`);
      } else if (action < 0.95) {
        // Not while a backup waits to be restored: see the top.
        if (!open && d.online && !d.relogin && !d.user.bootstrapped) await bootstrap(d.user);
      } else if (!open && d.online && !d.relogin) {
        await lostDevice(d);
      }
      for (const x of all) {
        if (x.online && rand() < 0.5) {
          trace(`${x.name} sync`);
          await x.engine!.syncNow();
        }
      }
      if (rand() < 0.15) await housekeeping();
      const crashes = rand();
      if (crashes < 0.15) {
        await revive();
        await crash(pick<KillPoint>(["after blob upload", "after commit", "mid-pull"]));
      } else if (crashes < 0.2) {
        await restartServer();
      }
      const backups = rand();
      if (!open && backups < 0.08) {
        open = await takeBackup(round);
      } else if (open && round - open.round >= 2 && backups < 0.25) {
        await restoreFrom(open);
        open = null;
      }
      await checkDeletedListed();
    }
    // A backup still waiting is restored now.
    if (open) {
      await restoreFrom(open);
      open = null;
    }

    // Past the retention period, housekeeping runs once more: the devices
    // still offline come back to pruned versions.
    await sleep(RETENTION_S * 1000 + 300);
    await housekeeping();
    // Everyone online; the owner's devices first, so activations happen.
    for (const d of all) d.online = true;
    await observe();
    // Users from before next keys who never logged in with the password do
    // now, so that the commitment is checked for every user.
    for (const u of users) if (!u.bootstrapped) await bootstrap(u);
    await relogin();
    // In every third seed a member leaves for good, so that the checks on
    // removed users always run.
    const staying = members.filter((u) => u.standing === "editor" || u.standing === "reader");
    if (seed % 3 === 1 && staying.length > 0) {
      await remove(first, pick(staying));
      await observe();
    }
    // A user who replaced keys while out of the vault, and then accepted an
    // invite, is never added: the owner's keyring pins the old keys and no
    // chain vouches for the change. The owner withdraws the invite.
    const pins = (await ringOf(first)).pins;
    for (const inv of await observer().listInvites(vaultId)) {
      const a = inv.accepted;
      const pinned = a && pins.get(a.userId);
      if (!a || !pinned || (b64u(pinned.boxPublic) === a.boxPublic && b64u(pinned.signPublic) === a.signPublic)) continue;
      const u = members.find((m) => m.devices[0]!.account.userId === a.userId)!;
      const pinsThief = u.thieves.some(
        (t) => equalBytes(t.keys.boxPublic, pinned.boxPublic) && equalBytes(t.keys.signPublic, pinned.signPublic),
      );
      expect(pinsThief, `seed ${seed}: the owner pins keys of ${u.name} no lost device held`).toBe(true);
      trace(`${first.name} withdraws ${u.name}'s invite: their keys changed`);
      const { ring, keys } = await ownerKeys(first);
      await revokeInvite(first.account.api, first.account, ring, keys, inv.id, []);
      await observe();
    }
    // Each engine's status as its last cycle left it, read before a cycle
    // started by a push notice can begin.
    const after = new Map<SimDevice, { state: string; pending: number; errors: unknown[] }>();
    for (let i = 0; i < 5; i++) {
      await revive();
      for (const d of all) {
        await d.engine!.syncNow();
        const { state, pending, errors } = d.engine!.status;
        after.set(d, { state, pending, errors });
      }
      await observe();
    }
    trace("final", users.map((u) => `${u.name}=${u.standing}`).join(" "));
    // Quiet: one more sync on every device commits nothing.
    const headSeq = async () => (await observer().changes(vaultId, 0, 1)).headSeq;
    const quiet = await headSeq();
    for (const d of all) await d.engine!.syncNow();
    expect(await headSeq(), `seed ${seed}: devices still upload`).toBe(quiet);
    // Housekeeping once more, on the final state: it may prune only what is
    // older than the newest versions.
    await housekeeping();

    const snaps = new Map<SimDevice, Record<string, string>>();
    for (const d of all) snaps.set(d, await snapshot(d.adapter));
    const reference = snaps.get(first)!;
    // The owner's devices were online for the final rounds: every accepted
    // invite was activated.
    expect(
      users.filter((u) => u.standing === "pending").map((u) => u.name),
      `seed ${seed}: still pending`,
    ).toEqual([]);
    for (const u of users) {
      if (u.standing === "out") continue;
      for (const d of u.devices) {
        const st = (await d.state.load(vaultId))!;
        const tracked = new Set(Object.values(st.files).filter((f) => !f.deleted && f.kind === "file").map((f) => f.path));
        const localOnly = new Set(st.localOnly ?? []);
        // Local copies stay on their device, and so do a reader's own new
        // files that never reached the server. Every other file must match.
        const ownOnly = (p: string) =>
          u.standing === "reader" && !tracked.has(p) && (d.ownNew.has(p) || d.haltRenamed.has(p) || d.restoreOnly.has(p));
        const shared = Object.fromEntries(Object.entries(snaps.get(d)!).filter(([p]) => !localOnly.has(p) && !ownOnly(p)));
        // No local copy reaches the shared files, apart from the known limit
        // of one renamed while the engine was halted at a removal.
        if (d !== first) {
          const uploaded = Object.keys(snaps.get(d)!).filter((p) => isLocalOnly(d, p) && !d.haltRenamed.has(p) && p in reference);
          expect(uploaded, `seed ${seed}: ${d.name}'s local copies are shared`).toEqual([]);
        }
        expect(shared, `seed ${seed}: ${d.name} (${u.standing}) differs`).toEqual(reference);
        expect(d.engine!.rejected, `seed ${seed}: ${d.name} rejected changes`).toEqual([]);
        expect(after.get(d)!, `seed ${seed}: ${d.name} state`).toMatchObject({ state: "idle", errors: [] });
        if (writes(u.standing)) {
          expect(after.get(d)!.pending, `seed ${seed}: ${d.name} pending`).toBe(0);
          expect(st.pending, `seed ${seed}: ${d.name} queued`).toEqual([]);
        }
      }
    }

    // No text lost: written while able to write, it is in the shared files;
    // otherwise it may be only on the device that wrote it (a local copy).
    const sharedText = Object.values(reference).join("\n");
    const lost = tokens.filter((t) => {
      if (knowinglyDeleted.has(t.text) || sharedText.includes(t.text)) return false;
      if (t.writable && t.user.lastDemotion < t.tick) return true;
      return !Object.values(snaps.get(t.device)!).join("\n").includes(t.text);
    });
    expect(
      lost.map((t) => `${t.text} by ${t.device.name}${t.writable ? "" : " (could not write)"}`),
      `seed ${seed}: lost text`,
    ).toEqual([]);

    // A user out of the vault cannot open its newest key.
    const ownerView = await loadVaultKeys(observer(), first.account, vaultId, (await ringOf(first)).pinFor(vaultId));
    const newest = Math.max(...ownerView.epochs.keys());
    const newestKey = ownerView.epochs.get(newest)!;
    const storedRows = storedEnvelopes(vaultId);
    const stored = storedRows.map((r) => r.sealed);
    const page = await observer().changes(vaultId, 0);
    const allChanges = page.changes;
    expect(Math.max(0, ...allChanges.map((c) => c.seq)), `seed ${seed}: the changes do not reach the head`).toBe(page.headSeq);
    const changes = allChanges.filter((c) => c.epoch === newest);

    // Every remaining file has its newest version. The server holds the row
    // its files row names (a deleted file's tombstone included), and it is
    // the newest the changes offer for the file.
    const filesRows = fromDb<{ fileId: string; version: number }>(
      "SELECT file_id AS fileId, version FROM files WHERE vault_id = ?",
      vaultId,
    );
    const newestOf = new Map<string, RemoteChange>();
    for (const c of allChanges) if ((newestOf.get(c.fileId)?.version ?? -1) < c.version) newestOf.set(c.fileId, c);
    expect(filesRows.length, `seed ${seed}: no files`).toBeGreaterThan(0);
    expect(
      Object.fromEntries([...newestOf].map(([id, c]) => [id, c.version])),
      `seed ${seed}: the changes miss a file's newest version`,
    ).toEqual(Object.fromEntries(filesRows.map((r) => [r.fileId, r.version])));
    // Those versions, opened, are the shared files, and every device in the
    // vault holds them.
    const serverFiles: Record<string, string> = {};
    for (const c of newestOf.values()) {
      if (c.deleted) continue;
      const record = await verifyRecord(ownerView, c, (blobId) => observer().getBlob(vaultId, blobId));
      expect(record.ok, `seed ${seed}: the newest version of ${c.fileId} does not verify`).toBe(true);
      if (!record.ok || record.meta.kind !== "file") continue;
      const opened = openContent(ownerView, c, record.meta, record.contentCt);
      expect(opened.ok && opened.content, `seed ${seed}: the newest version of ${record.meta.path} does not open`).toBeTruthy();
      if (opened.ok && opened.content) serverFiles[record.meta.path] = Buffer.from(opened.content).toString("latin1");
    }
    expect(serverFiles, `seed ${seed}: the server's newest versions differ from the shared files`).toEqual(reference);
    for (const u of users) {
      if (u.standing === "out") continue;
      for (const d of u.devices) {
        const st = (await d.state.load(vaultId))!;
        expect(st.cursor, `seed ${seed}: ${d.name} cursor`).toBe(page.headSeq);
        for (const [id, c] of newestOf) {
          expect(st.files[id]?.version, `seed ${seed}: ${d.name} holds another version of ${id}`).toBe(c.version);
        }
      }
    }
    for (const u of members) {
      if (u.standing !== "out") continue;
      removedChecked++;
      const d = u.devices[0]!;
      const refused = await session(u).keys(vaultId).catch((e: unknown) => e);
      expect(refused, `seed ${seed}: ${u.name} still gets keys`).toBeInstanceOf(SyncApiError);
      expect((refused as SyncApiError).status).toBe(404);
      // Every key the user ever held: the current ones and those replaced.
      const opened = [...u.held, ...stored].flatMap((s) => openWith(s, [d.account.keys, ...d.account.previousKeys]) ?? []);
      expect(opened.some((k) => equalBytes(k, newestKey)), `seed ${seed}: ${u.name} opens the newest key`).toBe(false);
      for (const c of changes) {
        for (const k of opened) expect(() => decrypt(k, fromB64u(c.meta), `${vaultId}|${c.fileId}|${c.version}`)).toThrow();
      }
      // Devices of a user who moved to a vault of their own are checked
      // below.
      if (!u.home) for (const x of u.devices) expect(after.get(x)!.state, `seed ${seed}: ${x.name} state`).toBe("removed");
    }
    // A user who uploaded their folder as a vault of their own: every one of
    // their devices syncs it, cleanly, and they hold the same files (apart
    // from local copies).
    for (const u of users) {
      if (!u.home) continue;
      movedChecked++;
      let mine: Record<string, string> | null = null;
      for (const d of u.devices) {
        expect(d.home, `seed ${seed}: ${d.name} is not on ${u.name}'s own vault`).toBe(u.home);
        expect(after.get(d)!, `seed ${seed}: ${d.name} state`).toMatchObject({ state: "idle", errors: [] });
        const st = (await d.state.load(u.home))!;
        expect(st.pending, `seed ${seed}: ${d.name} queued`).toEqual([]);
        const localOnly = new Set(st.localOnly ?? []);
        const files = Object.fromEntries(Object.entries(snaps.get(d)!).filter(([p]) => !localOnly.has(p)));
        if (mine) expect(files, `seed ${seed}: ${d.name} differs in ${u.name}'s own vault`).toEqual(mine);
        mine = files;
      }
    }

    // Every user in the vault has a next key now: their chain entry commits
    // to it, those from before next keys included.
    for (const u of users) {
      if (u.standing === "out" || u.standing === "pending") continue;
      const a = u.devices.find((x) => !x.relogin)!.account;
      expect(a.nextSignHash, `seed ${seed}: ${u.name} has no next key`).toBeTruthy();
      expect(ownerView.members.get(a.userId)?.nextSignHash, `seed ${seed}: ${u.name}'s chain entry commits to another key`).toBe(
        a.nextSignHash,
      );
      commitmentChecks++;
      if (u.old) bootstrapChecks++;
    }

    // Replaced keys. `rekeyedAt` is the first version after the loss at
    // which the user's chain entry stops naming the thief's keys (a rekey,
    // an add with other keys, or a removal); none names them again. No
    // epoch from then on is open to them (sealed to the old box key, for the
    // user or anyone else), and every change by the user from then on
    // verifies with the keys the chain names, not with them.
    const epochOf = new Map(ownerView.epochSigners);
    const head = ownerView.membershipVersion;
    const blobs = new Map<string, Uint8Array>();
    for (const u of users) {
      const userId = u.devices[0]!.account.userId;
      u.thieves.forEach((t, i) => {
        // Positive control: the thief (holding every key replaced so far)
        // opens what the user was served before the loss.
        const held = u.thieves.slice(0, i + 1).map((x) => x.keys);
        if (t.served.length > 0) {
          expect(t.served.some((x) => openWith(x, held) !== null), `seed ${seed}: ${u.name}'s thief opens nothing served`).toBe(true);
        }
      });
      for (const t of u.thieves) {
        const entry = (v: number) => ownerView.membersAt.get(v)?.get(userId);
        const named = (v: number) => {
          const m = entry(v);
          return !!m && (equalBytes(m.boxPublic, t.keys.boxPublic) || equalBytes(m.signPublic, t.keys.signPublic));
        };
        // Still named at the head: never rekeyed, which the final rounds
        // must have done.
        expect(named(head), `seed ${seed}: ${u.name}'s old keys still named`).toBe(false);
        // Without a change (the user stayed out, or only pending), every
        // version after the loss counts.
        let rekeyedAt = t.version + 1;
        for (let v = t.version + 1; v <= head; v++) {
          if ((entry(v) && !named(v)) || (!entry(v) && named(v - 1))) {
            rekeyedAt = v;
            break;
          }
        }
        for (let v = rekeyedAt; v <= head; v++) {
          expect(named(v), `seed ${seed}: the chain names ${u.name}'s old keys again at ${v}`).toBe(false);
        }
        for (const r of storedRows) {
          if (epochOf.get(r.epoch)! < rekeyedAt) continue;
          thiefChecks++;
          expect(openWith(r.sealed, [t.keys]), `seed ${seed}: ${u.name}'s old keys open epoch ${r.epoch} (for ${r.userId})`).toBeNull();
          if (r.userId === userId) {
            // Sealed to keys the chain names for the user from the epoch on
            // (a grant after a later rekey replaces it with newer ones).
            const a = u.devices[0]!.account;
            const boxes = [...ownerView.membersAt]
              .filter(([v]) => v >= epochOf.get(r.epoch)!)
              .flatMap(([, ms]) => (ms.has(userId) ? [ms.get(userId)!.boxPublic] : []));
            const chainKeys = [a.keys, ...a.previousKeys].filter((k) => boxes.some((b) => equalBytes(b, k.boxPublic)));
            expect(openWith(r.sealed, chainKeys), `seed ${seed}: ${u.name}'s epoch ${r.epoch} not sealed to chain keys`).not.toBeNull();
          }
        }
        for (const c of allChanges) {
          if (c.userId !== userId || c.membershipVersion < rekeyedAt) continue;
          thiefChecks++;
          let content: Uint8Array | null = null;
          if (c.contentBlobId) {
            content = blobs.get(c.contentBlobId) ?? (await observer().getBlob(vaultId, c.contentBlobId));
            blobs.set(c.contentBlobId, content);
          }
          const record: ChangeRecord = {
            vaultId, fileId: c.fileId, version: c.version, baseVersion: c.baseVersion, epoch: c.epoch, deleted: c.deleted,
            metaHash: b64u(sha256(fromB64u(c.meta))), contentHash: content ? b64u(sha256(content)) : null,
            userId, membershipVersion: c.membershipVersion,
          };
          const author = ownerView.membersAt.get(c.membershipVersion)!.get(userId)!;
          const sig = fromB64u(c.signature);
          const by = (k: Uint8Array) => verify(CHANGE_DOMAIN, record, sig, k);
          expect(by(author.signPublic), `seed ${seed}: ${u.name}'s change ${c.seq} by the chain's key`).toBe(true);
          expect(by(t.keys.signPublic), `seed ${seed}: ${u.name}'s change ${c.seq} by old keys`).toBe(false);
        }
      }
    }
  } catch (e) {
    if (process.env.SIM_TRACE_DIR) writeFileSync(join(process.env.SIM_TRACE_DIR, `seed-${seed}.txt`), `${traced.join("\n")}\n${String(e)}\n`);
    throw e;
  } finally {
    for (const d of all) await d.engine?.stop();
  }
}

describe("sharing simulation", () => {
  const raw = process.env.SIM_SEEDS ?? "10";
  const seeds = Number(raw);
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error(`SIM_SEEDS must be a whole number of seeds, at least 1, not "${raw}"`);
  for (let seed = 1; seed <= seeds; seed++) {
    it(`shared vault converges through role changes and removal (seed ${seed})`, () => runSeed(seed), 120_000);
  }
  it("checked at least one removed user across the seeds", () => {
    expect(removedChecked).toBeGreaterThan(0);
  });
  it("checked envelopes and changes against lost devices' keys across the seeds", () => {
    expect(thiefChecks).toBeGreaterThan(0);
  });
  it("pruned versions, some of them never received by a device offline past the retention period", () => {
    expect(prunedRows).toBeGreaterThan(0);
    expect(missedRows).toBeGreaterThan(0);
  });
  it("checked the commitments of users from before next keys across the seeds", () => {
    expect(commitmentChecks).toBeGreaterThan(0);
    expect(bootstrapChecks).toBeGreaterThan(0);
  });
  it("ran every crash and restore action and every recovery path across the seeds", () => {
    process.stderr.write(`crash and restore counts: ${JSON.stringify({ ...ran, unfiredKills, movedChecked })}\n`);
    // A vault gone for a user takes a member who joined after a backup and
    // a keyring that went back with the server: some runs have none, so it
    // is counted, not required.
    const optional = ["deleted too old to check", "vault gone", "upload as new"];
    const required = Object.entries(ran).filter(([k]) => !optional.includes(k));
    expect(required.filter(([, n]) => n === 0).map(([k]) => k)).toEqual([]);
  });
});
