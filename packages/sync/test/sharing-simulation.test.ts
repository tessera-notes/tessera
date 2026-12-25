// Randomised convergence test for shared vaults: an owner and two members,
// each on two devices, edit, rename and delete while going offline and
// online, while the owner changes roles, removes and re-invites members and
// revokes invites. At the end the devices of the owner and of every active
// member are identical (apart from each device's local copies), no text a
// user wrote while they could write is lost, and a user who is out of the
// vault cannot open its newest key.

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import { decrypt, equalBytes, fromB64u, openSealed } from "../src/crypto";
import { connectExistingVault, connectNewVault } from "../src/engine";
import { Keyring, MemoryKeyringVersionStore } from "../src/keyring";
import type { Role } from "../src/records";
import { acceptInvite, changeRole, createInvite, parseInviteLink, removeMember, revokeInvite } from "../src/sharing";
import { loadVaultKeys } from "../src/vault-keys";
import { ALL_ON, device, newUser, snapshot, type Device } from "./helpers/devices";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, { name: "x", platform: "test" });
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

/** Where a user stands, as the owner's chain and invite list say. */
type Standing = Role | "pending" | "out";
const writes = (s: Standing) => s === "owner" || s === "editor";

interface SimUser {
  name: string;
  devices: SimDevice[];
  /** An invite link sent to this user and not accepted yet. */
  link: string | null;
  standing: Standing;
  /** The tick of the last time this user stopped being able to write. */
  lastDemotion: number;
  /** Every envelope this user was ever served, collected before removals. */
  held: string[];
}

interface SimDevice extends Device {
  online: boolean;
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

/** Every envelope the server stores for a vault, read from its database: what
 * a server colluding with a removed member could hand out. */
function storedEnvelopes(vaultId: string): string[] {
  const db = new DatabaseSync(join(server.dataDir, "tessera.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT sealed FROM envelopes WHERE vault_id = ?").all(vaultId) as { sealed: string }[]).map((r) => r.sealed);
  } finally {
    db.close();
  }
}

async function runSeed(seed: number) {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const trace = process.env.SIM_TRACE === String(seed) ? (...a: unknown[]) => void process.stderr.write(`${a.join(" ")}\n`) : () => {};
  let tick = 0;

  const users: SimUser[] = [];
  const all: SimDevice[] = [];
  for (const name of ["Owner", "Ann", "Ben"]) {
    const creds = await newUser(server);
    const user: SimUser = { name, devices: [], link: null, standing: name === "Owner" ? "owner" : "out", lastDemotion: 0, held: [] };
    for (const which of ["laptop", "phone"]) {
      const d = {
        online: true,
        seen: new MemoryKeyringVersionStore(),
        user,
        localOnly: new Set<string>(),
        created: new Set<string>(),
        ownNew: new Set<string>(),
      } as SimDevice;
      const gate: typeof fetch = async (input, init) => {
        if (!d.online) throw new TypeError("offline");
        return fetch(input, init);
      };
      const files: Record<string, string> = name === "Owner" && which === "laptop" ? { "start.md": "start\n" } : {};
      Object.assign(d, await device(server, creds, `${name} ${which}`, files, gate));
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
  const connect = async (d: SimDevice) => {
    d.engine = await connectExistingVault({
      vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name,
      options: ALL_ON, vaultId, keyring: await ringOf(d), keyringSeen: d.seen, ...timing,
    });
    d.engine.on("activity", (x) => trace(`  ${d.name} ${JSON.stringify(x)}`));
    d.engine.on("error", (e) => trace(`  ${d.name} error ${String(e)}`));
  };
  first.engine.on("activity", (x) => trace(`  ${first.name} ${JSON.stringify(x)}`));
  await connect(owner.devices[1]!);

  // The chain and invite list, read as the owner without the gate.
  const observer = ungated(first);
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
    const invites = await observer.listInvites(vaultId);
    const chain = [...(await observer.keys(vaultId)).membership].sort((a, b) => a.version - b.version);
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
    const held = await ungated(u.devices[0]!).keys(vaultId);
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
    await acceptInvite(d.account.api, d.account, await ringOf(d), u.link!);
    trace(`${d.name} accepts`);
    u.link = null;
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

  /** A device whose engine stopped at a removal starts again once its user
   * is back in the vault (pending or active). */
  const revive = async () => {
    for (const d of all) {
      if (d.online && d.user.standing !== "out" && d.engine!.status.state === "removed") {
        trace(`${d.name} reconnects`);
        await d.engine!.stop();
        await connect(d);
      }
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
      if (u.link && u.devices[0]!.online) choices.push(() => accept(u), () => accept(u));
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
        if (u.standing === "out" && !u.link) choices.push(() => invite(d, u, rand() < 0.5 ? "editor" : "reader"));
      }
    }
    if (choices.length) await pick(choices)();
    await observe();
  };

  const isLocalOnly = (d: SimDevice, path: string) => path.includes("(local copy") || d.localOnly.has(path);

  try {
    for (let round = 0; round < 40; round++) {
      await observe();
      await revive();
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
        const f = pick(files);
        const text = `token-${seed}-${counter++}`;
        tokens.push({ text, device: d, user: d.user, writable: writes(d.user.standing) && !isLocalOnly(d, f.path), tick: ++tick });
        await d.vault.modify(f, (await d.vault.read(f)) + text + "\n");
        trace(`${d.name} (${d.user.standing}) append ${text} to ${f.path}`);
      } else if (action < 0.7 && files.length) {
        const f = pick(files);
        const to = `${pick(["", "notes/", "moved/"])}renamed${seed}-${counter++}.md`;
        trace(`${d.name} rename ${f.path} -> ${to}`);
        if (!d.vault.getAbstractFileByPath(to)) {
          if (isLocalOnly(d, f.path)) d.localOnly.add(to);
          for (const set of [d.created, d.ownNew]) if (set.delete(f.path)) set.add(to);
          await d.vault.rename(f, to);
        }
      } else if (action < 0.8 && files.length) {
        const f = pick(files);
        for (const t of (await d.vault.read(f)).split("\n")) if (t.startsWith("token-")) knowinglyDeleted.add(t);
        trace(`${d.name} delete ${f.path}`);
        await d.vault.delete(f);
      } else if (action < 0.9) {
        d.online = !d.online;
        trace(`${d.name} online=${d.online}`);
      }
      for (const x of all) {
        if (x.online && rand() < 0.5) {
          trace(`${x.name} sync`);
          await x.engine!.syncNow();
        }
      }
    }

    // Everyone online; the owner's devices first, so activations happen.
    for (const d of all) d.online = true;
    await observe();
    // In every third seed a member leaves for good, so that the checks on
    // removed users always run.
    const staying = members.filter((u) => u.standing === "editor" || u.standing === "reader");
    if (seed % 3 === 1 && staying.length > 0) {
      await remove(first, pick(staying));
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
    const headSeq = async () => (await observer.changes(vaultId, 0, 1)).headSeq;
    const quiet = await headSeq();
    for (const d of all) await d.engine!.syncNow();
    expect(await headSeq(), `seed ${seed}: devices still upload`).toBe(quiet);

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
        const ownOnly = (p: string) => u.standing === "reader" && !tracked.has(p) && d.ownNew.has(p);
        const shared = Object.fromEntries(Object.entries(snaps.get(d)!).filter(([p]) => !localOnly.has(p) && !ownOnly(p)));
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
    const ownerView = await loadVaultKeys(observer, first.account, vaultId, (await ringOf(first)).pinFor(vaultId));
    const newest = Math.max(...ownerView.epochs.keys());
    const newestKey = ownerView.epochs.get(newest)!;
    const stored = storedEnvelopes(vaultId);
    const changes = (await observer.changes(vaultId, 0)).changes.filter((c) => c.epoch === newest);
    for (const u of members) {
      if (u.standing !== "out") continue;
      removedChecked++;
      const d = u.devices[0]!;
      const refused = await ungated(d).keys(vaultId).catch((e: unknown) => e);
      expect(refused, `seed ${seed}: ${u.name} still gets keys`).toBeInstanceOf(SyncApiError);
      expect((refused as SyncApiError).status).toBe(404);
      const opened = [...u.held, ...stored].flatMap((s) => {
        try {
          return [openSealed(fromB64u(s), d.account.keys)];
        } catch {
          return [];
        }
      });
      expect(opened.some((k) => equalBytes(k, newestKey)), `seed ${seed}: ${u.name} opens the newest key`).toBe(false);
      for (const c of changes) {
        for (const k of opened) expect(() => decrypt(k, fromB64u(c.meta), `${vaultId}|${c.fileId}|${c.version}`)).toThrow();
      }
      for (const x of u.devices) expect(after.get(x)!.state, `seed ${seed}: ${x.name} state`).toBe("removed");
    }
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
});
